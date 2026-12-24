// Lends a character the clips it lacks from another character's pack (#1059), so a person whose own pack has no
// lying-down, driving or phone clip is still drawn skinned in those states instead of as the voxel figure.
//
// Both packs are Mixamo rigs, but with their own proportions, bone axes and bind poses, so local turns are not
// copied. The donor's clip is sampled at 30 frames a second, each bone's change from its bind is taken in model space
// (`world * bindWorld^-1`, both characters normalized to stand facing -Z) and put on the target's bind, then turned
// back into the target's local turns; the hips' path is scaled by the ratio of standing hip heights. The result is
// an ordinary linear clip on the target, baked once per pack.
//
// No retarget can pose an arm whose joints are not inside it, so a pack whose wrists are not in its hands is not lent
// the phone clip: its own idle, which hardly turns the arms, plays instead (#1293). Every shipped pack passes since
// the bodega clerk was re-rigged (#1319).
//
// Pure TypeScript with no GPU imports, so `engine/test/character-skin.mjs` runs it in Node on the shipped packs.
import type { CanonicalClipKey, CharacterAsset, CharacterChannel, CharacterClip } from '../../engine/page/character-format.ts'
import { buildClipNameLookup, CHR_STATIC_FLOATS } from '../../engine/page/character-format.ts'
import { moveName } from '../../engine/page/moves.ts'
import { SF_PLAYER_SKIN } from '../../engine/page/sf-resident-roster.ts'
import { finish, goOnFor } from '../../engine/page/slices.ts'
import { forwardKinematics, limbRigFor, solveLeg } from './character-ik.ts'
import { exactClipIndex, needsBriskWalk, sampleClipPose } from './character-anim.ts'
import { decomposeSimilarity, faceBindForward } from './character-ragdoll.ts'

/** Only bake these for playable avatars and NPCs that actually use them. */
export const ACTION_CLIPS: readonly CanonicalClipKey[] = [
  'carOpenRight', 'carEnterRight', 'strike', 'kick',
  'pistolAim1h', 'pistolFire1h', 'pistolAim2h', 'pistolFire67', 'pistolFireDeagle',
  'rifleAim', 'rifleFire', 'awpFire', 'rifleHold', 'pistolHold2h',
  'pistolDraw', 'rifleDraw', 'pistolHolster', 'rifleHolster', 'pistolSwap', 'pistolToRifle', 'rifleToPistol',
]

/** The clip slots a street character may borrow, in the order they are looked for among the donors. */
export const BORROWED_CLIPS: readonly CanonicalClipKey[] = [
  'getUpProne', 'getUpSupine', 'hitArmed', 'hitUnarmed', 'hit', 'drive', 'sit', 'phoneRead', 'film', 'yell',
  'crouch', 'crouchWalk', 'cower', 'startle', 'fall', 'jetHover', 'jetCruise', 'land', 'idleFidget1', 'idleFidget2',
  'carOpen', 'carPull', 'carEnter', 'jump', 'walk', 'run', 'sprint',
  'briskWalk', 'stroll',
  // Getting over, onto and off things (#2498): the numbers of each take are in traversal-clips.ts.
  'vaultSpeed', 'vaultKong', 'vaultStep', 'mantleRun', 'mantleHigh', 'wallClimb', 'wallUp', 'ledgeHang', 'ledgeClimb', 'ledgeHop', 'shimmyL', 'shimmyR',
  'dropRoll', 'landHeavy', 'leap', 'slide', 'hoodSlide', ...ACTION_CLIPS,
]

/** The takes for a car's right-hand doors: the left one's as a mirror shows them, made from the rig's own clip (#2447). */
export const MIRRORED_CLIPS: Readonly<Partial<Record<CanonicalClipKey, CanonicalClipKey>>> = { carOpenRight: 'carOpen', carEnterRight: 'carEnter' }

const BAKE_FPS = 30

/** Slots that hold the hands up to the body, where hand joints outside the hands' skin show at once. */
const NEEDS_HANDS: ReadonlySet<CanonicalClipKey> = new Set(['phoneRead', 'film'])
/**
 * The furthest the middle of a hand's skin may be from its wrist joint, in forearm lengths. A hand is shorter than a
 * forearm, so a well rigged one is far inside this (the shipped packs stay under 0.25; the clerk was at 2.7 before #1319).
 */
const HAND_SKIN_MAX = 0.5

function normName(name: string): string {
  return name.toLowerCase().replace(/^.*mixamorig:?/, '').replace(/[^a-z0-9]/g, '')
}

/** The bone on the body's other side: a left one's right one, and the middle ones themselves. */
export const otherSide = (name: string): string => name.startsWith('left') ? `right${name.slice(4)}` : name.startsWith('right') ? `left${name.slice(5)}` : name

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

/** Where a joint sits in the mesh's own space: the point its inverse bind matrix takes to zero, whatever its scales. */
function jointInMesh(asset: CharacterAsset, joint: number): [number, number, number] {
  const m = asset.inverseBindMatrices.subarray(joint * 16, joint * 16 + 16)
  // Solve A p = -t by Cramer's rule; A's columns are m[0..2], m[4..6] and m[8..10].
  const det3 = (a: number, b: number, c: number) =>
    m[a] * (m[b + 1] * m[c + 2] - m[b + 2] * m[c + 1])
    - m[a + 1] * (m[b] * m[c + 2] - m[b + 2] * m[c])
    + m[a + 2] * (m[b] * m[c + 1] - m[b + 1] * m[c])
  const det = det3(0, 4, 8) || 1
  return [-det3(12, 4, 8) / det, -det3(0, 12, 8) / det, -det3(0, 4, 12) / det]
}

const handsChecked = new WeakMap<CharacterAsset['nodes'], boolean>()

/**
 * Whether each wrist joint is inside the hand it moves: the middle of the vertices it mostly owns is near it. A side
 * with no such joint or vertices is not judged.
 */
export function handsInSkin(asset: CharacterAsset): boolean {
  const known = handsChecked.get(asset.nodes)
  if (known !== undefined) return known
  let inside = true
  for (const side of ['left', 'right']) {
    const joint = (part: string) => asset.jointNodes.findIndex((n) => normName(asset.nodes[n].name) === side + part)
    const hand = joint('hand'), elbow = joint('forearm')
    if (hand < 0 || elbow < 0) continue
    let x = 0, y = 0, z = 0, n = 0
    for (let v = 0; v < asset.vertexCount; v++) {
      let weight = 0
      for (let i = 0; i < 4; i++) if (asset.skinJoints[v * 4 + i] === hand) weight += asset.skinWeights[v * 4 + i]
      if (weight < 0x8000) continue
      const o = v * CHR_STATIC_FLOATS
      x += asset.staticVertices[o]; y += asset.staticVertices[o + 1]; z += asset.staticVertices[o + 2]
      n++
    }
    if (!n) continue
    const w = jointInMesh(asset, hand), e = jointInMesh(asset, elbow)
    const off = Math.hypot(x / n - w[0], y / n - w[1], z / n - w[2])
    if (off > HAND_SKIN_MAX * Math.hypot(w[0] - e[0], w[1] - e[1], w[2] - e[2])) inside = false
  }
  handsChecked.set(asset.nodes, inside)
  return inside
}

/** Whether `target`'s rig can wear a lent `key`. A slot it cannot is left empty for good. */
export function canBorrow(target: CharacterAsset, key: CanonicalClipKey): boolean {
  if (key === 'briskWalk') return needsBriskWalk(target)
  return !NEEDS_HANDS.has(key) || handsInSkin(target)
}

/**
 * Bakes `donor.clips[clipIdx]` onto `target`'s rig. Returns `null` when the two share no hips. `mirrored`: as a mirror
 * shows it, each bone doing what its fellow on the other side did. (The body faces -Z, so the mirror stands at x = 0. A
 * turn's axis is a pseudovector: its x stays and its y and z change sign. Taken from the binds, no joint is turned inside out.)
 */
export function retargetClip(target: CharacterAsset, donor: CharacterAsset, clipIdx: number, mirrored = false): CharacterClip | null {
  return finish(retargetSteps(target, donor, clipIdx, mirrored))
}

/** The same, stopping after every frame of the clip: a clip is 1 to 4 ms of work (#2590). */
export function* retargetSteps(target: CharacterAsset, donor: CharacterAsset, clipIdx: number, mirrored = false): Generator<void, CharacterClip | null, void> {
  const clip = donor.clips[clipIdx]
  const tn = target.nodes.length, dn = donor.nodes.length
  const donorByName = new Map<string, number>()
  donor.nodes.forEach((nd, i) => { const k = normName(nd.name); if (!donorByName.has(k)) donorByName.set(k, i) })
  // Each target bone's donor bone. Only bones that both skeletons name; the rest keep their bind.
  const match = new Int32Array(tn).fill(-1)
  target.nodes.forEach((nd, i) => { const name = normName(nd.name), d = donorByName.get(mirrored ? otherSide(name) : name); if (d !== undefined) match[i] = d })
  const tHips = target.bones.hips, dHips = donor.bones.hips
  if (tHips < 0 || dHips < 0 || match[tHips] !== dHips) return null

  // Keep the target's scene frame. Some exports share an AuxScene by name
  // but differ by a quarter turn. Baking that turn above the hips loses it
  // when a borrowed upper body is layered on a native run (#1405).
  for (let i = target.nodes[tHips].parent; i >= 0; i = target.nodes[i].parent) match[i] = -1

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
  const legs = clipIdx === donor.clipAliases.walk || clipIdx === donor.clipAliases.stroll ? limbRigFor(target) : null
  const wm = legs ? new Float32Array(tn * 16) : null
  for (let f = 0; f < frames; f++) {
    yield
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
        if (mirrored) { delta[1] = -delta[1]; delta[2] = -delta[2] }
        qmul(delta, 0, tbq, i * 4, want, 0)
        inv[0] = -pq[po]; inv[1] = -pq[po + 1]; inv[2] = -pq[po + 2]; inv[3] = pq[po + 3]
        qmul(inv, 0, want, 0, loc, 0)
        tR[i * 4] = loc[0]; tR[i * 4 + 1] = loc[1]; tR[i * 4 + 2] = loc[2]; tR[i * 4 + 3] = loc[3]
        if (i === tHips) {
          // The donor's hip path in model space, scaled to the target's hip height, into the parent's frame.
          const mx = dwp[dHips * 3] * (mirrored ? -hipScale : hipScale), my = dwp[dHips * 3 + 1] * hipScale, mz = dwp[dHips * 3 + 2] * hipScale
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
    // A differently proportioned shoe can scuff the road in mid-swing even
    // with matching bone rotations. Restore the recorded toe lift at bake time.
    if (legs && wm) {
      forwardKinematics(target, tT, tR, tS, wm)
      for (let side = 0; side < 2; side++) {
        const leg = side ? legs.legR : legs.legL
        const toe = side ? legs.toeR : legs.toeL
        if (!leg || toe < 0 || match[toe] < 0) continue
        // A longer shin can put the knee behind the hip-ankle line even
        // when the toe already clears. Use the same bend as the ground fit.
        const dy = Math.max(0, Math.min(0.5, dwp[match[toe] * 3 + 1] * hipScale - twp[toe * 3 + 1]))
        const a = leg[2] * 16
        solveLeg(target, wm, tR, leg, wm[a + 12], wm[a + 13] + dy, wm[a + 14])
      }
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
  return { name: mirrored ? mirroredName(clip.name) : `${clip.name} (from ${donor.name})`, duration: clip.duration, channels }
}

const mirroredName = (name: string): string => `${name} (mirrored)`

/**
 * Returns `target` with every slot in `keys` it lacks baked from the first donor that has it (the same object when
 * nothing was missing or no donor had it). The new clips are appended, so existing clip indices stay valid. A slot the
 * rig cannot wear (`canBorrow`) stays empty.
 */
export function borrowClips(
  target: CharacterAsset,
  donors: readonly CharacterAsset[],
  keys: readonly CanonicalClipKey[] = BORROWED_CLIPS,
): CharacterAsset {
  return finish(borrowSteps(target, donors, keys))
}

/** The same, a frame of a clip at a time. */
export function* borrowSteps(
  target: CharacterAsset,
  donors: readonly CharacterAsset[],
  keys: readonly CanonicalClipKey[] = BORROWED_CLIPS,
): Generator<void, CharacterAsset, void> {
  const clips = [...target.clips]
  const aliases: Partial<Record<CanonicalClipKey, number>> = { ...target.clipAliases }
  const baked = new Map<string, number>()
  let lent = false
  for (const key of keys) {
    if (aliases[key] !== undefined || !canBorrow(target, key)) continue
    const of = MIRRORED_CLIPS[key]
    if (of) {
      const own = aliases[of], clip = own === undefined ? null : yield* retargetSteps(target, { ...target, clips }, own, true)
      if (clip) { aliases[key] = clips.length; clips.push(clip); lent = true }
      continue
    }
    for (const donor of donors) {
      if (donor === target) continue
      const idx = donor.clipAliases[key === 'briskWalk' ? 'walk' : key]
      if (idx === undefined) continue
      const tag = `${donor.clips[idx].name} (from ${donor.name})`
      // A clip lent on an earlier call (the page lends one slot a frame) is found by its name and shared.
      let at = baked.get(tag)
      if (at === undefined) { const had = clips.findIndex((c) => c.name === tag); if (had >= 0) at = had }
      if (at === undefined) {
        const clip = yield* retargetSteps(target, donor, idx)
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
  // Clips are only ever added, so a name lent by `lendClip` still points where it did.
  return { ...target, clips, clipAliases: aliases, clipNameLookup: new Map([...buildClipNameLookup(clips), ...(target.clipNameLookup ?? [])]) }
}

/**
 * Returns `target` with the one clip called `name` baked from the first donor that has it, found by that name from then
 * on (#1968). The name means on a donor what it means in play: an exact clip name or a canonical key, never part of a
 * name. The same object when no donor has it or the rig cannot wear it.
 */
export function lendClip(target: CharacterAsset, donors: readonly CharacterAsset[], name: string): CharacterAsset {
  const asked = name.trim().toLowerCase()
  for (const donor of donors) {
    if (donor === target) continue
    const idx = exactClipIndex(donor, asked)
    if (idx < 0 || (idx === donor.clipAliases.phoneRead && !canBorrow(target, 'phoneRead'))) continue
    const tag = `${donor.clips[idx].name} (from ${donor.name})`
    // A fixed slot may have been lent this very clip already.
    let at = target.clips.findIndex((c) => c.name === tag), clips = target.clips
    if (at < 0) {
      const clip = retargetClip(target, donor, idx)
      if (!clip) continue
      at = clips.length
      clips = [...clips, clip]
    }
    return { ...target, clips, clipNameLookup: new Map([...buildClipNameLookup(clips), ...(target.clipNameLookup ?? []), [asked, at]]) }
  }
  return target
}

/** The most names a rig remembers being asked for: the oldest goes first. */
export const CLIP_ASKS_MOST = 64
/** The clips a rig has been asked for by name: `seen` ones are not looked for again until the donors change, `wanted` ones wait for a bake. */
export interface ClipAsks { readonly seen: Set<string>; readonly wanted: string[] }
export const clipAsks = (): ClipAsks => ({ seen: new Set(), wanted: [] })

/** Someone on this rig is to play `sent`. Asked every frame: after the first time it is one look in a set, found or not. */
export function askClip(asks: ClipAsks, asset: CharacterAsset, sent: string): void {
  const name = moveName(sent)
  if (name === null || asks.seen.has(name)) return
  if (asks.seen.size >= CLIP_ASKS_MOST) {
    const oldest = asks.seen.values().next().value!
    asks.seen.delete(oldest)
    const waiting = asks.wanted.indexOf(oldest)
    if (waiting >= 0) asks.wanted.splice(waiting, 1)
  }
  asks.seen.add(name)
  if (exactClipIndex(asset, name) < 0) asks.wanted.push(name)
}

/** The donors have changed: what none of them had may be found now. */
export function forgetAsks(asks: ClipAsks): void {
  asks.seen.clear()
  asks.wanted.length = 0
}

/** What lending needs of a rig that is loaded. */
export interface Borrower {
  readonly id: string
  asset: CharacterAsset
  readonly asks: ClipAsks
  /** How many donors `borrowKeys` was last worked out from; 0 to work it out again. */
  borrowFor: number
  borrowKeys: CanonicalClipKey[]
  needsActions: boolean
  /** The slot being filled over several frames: from which asset and how many donors, and what is left to do. */
  loan?: { readonly from: CharacterAsset; readonly donors: number; readonly key: CanonicalClipKey; readonly steps: Generator<void, CharacterAsset, void> } | null
}

/** A donor has come or gone or changed: every rig looks again, for the fixed slots and the names. */
export function donorsChanged(models: Iterable<Borrower>): void {
  for (const model of models) { model.borrowFor = 0; forgetAsks(model.asks) }
}

export interface Loans {
  readonly models: ReadonlyMap<string, Borrower>
  /** The id of the rig the player wears. */
  readonly player: string | null
  /** The packs that lend (`sfDonorSkins`), the player's first. */
  readonly donorSlugs: readonly string[]
  readonly loading: { has(slug: string): boolean }
  /** Donors that would not load; they are not asked for again. */
  readonly failed: Set<string>
  load(slug: string): Promise<unknown>
  /** What a frame may spend on filling a slot (ms). Unset: as long as the clip takes. */
  readonly sliceMs?: number
}

/**
 * One frame of lending: fetches the donors that are not here and bakes at most one clip (1 to 4 ms; a whole pack at once
 * is 7 to 17 ms, a visible hitch): at once for someone who is to play it now, else for `sliceMs` of the frame (#2590).
 * Returns what went wrong, or null.
 */
export function stepLoans({ models, player, donorSlugs, loading, failed, load, sliceMs = Infinity }: Loans): string | null {
  const donors: CharacterAsset[] = []
  for (const slug of donorSlugs) {
    const m = models.get(slug)
    if (m) donors.push(m.asset)
    else if (!loading.has(slug) && !failed.has(slug)) void load(slug).catch(() => { failed.add(slug) })
  }
  if (!donors.length) return null
  let error: string | null = null
  // A clip someone is to play now goes before the slots that may be wanted later, the player's first (#1968). The
  // player's own pack is the first choice for it: while it may still come, another donor's clip is not taken instead.
  if (models.has(SF_PLAYER_SKIN) || failed.has(SF_PLAYER_SKIN)) {
    const own = player ? models.get(player) : undefined
    let asked = own?.asks.wanted.length ? own : undefined
    if (!asked) for (const m of models.values()) if (m.asks.wanted.length) { asked = m; break }
    const name = asked?.asks.wanted.shift()
    if (asked && name !== undefined) {
      const had = asked.asset
      try {
        asked.asset = lendClip(had, donors, name)
      } catch (e) {
        error = `lending "${name}" to ${asked.id}: ${e instanceof Error ? e.message : String(e)}`
      }
      // Found on no donor it costs a look at a few names: the frame's bake is still to be had.
      if (asked.asset.clips !== had.clips) return error
    }
  }
  // The slot begun is filled first, unless its rig or the donors have changed: then it is begun again.
  for (const m of models.values()) {
    const { loan } = m
    if (!loan) continue
    if (loan.from === m.asset && loan.donors === donors.length && m.borrowFor === donors.length) return goOnLending(m, sliceMs) ?? error
    m.loan = null
    if (m.borrowFor === donors.length) m.borrowKeys.unshift(loan.key)
  }
  let next: Borrower | undefined
  for (const m of models.values()) {
    // As the player the default skin has every clip of its own but `sit`: without it the driver of a kart stood on
    // the seat (#1861).
    const onlySit = m.id === SF_PLAYER_SKIN && player === SF_PLAYER_SKIN
    if (m.borrowFor !== donors.length) {
      m.borrowFor = donors.length
      m.borrowKeys = BORROWED_CLIPS.filter((k) => m.asset.clipAliases[k] === undefined && (!onlySit || k === 'sit' || MIRRORED_CLIPS[k] !== undefined) &&
        (m.needsActions || !ACTION_CLIPS.includes(k)))
    }
    if (!m.borrowKeys.length) continue
    // Service the player and active combatants first, still only one bake a frame.
    if (m.id === player) { next = m; break }
    if (!next || (m.needsActions && !next.needsActions)) next = m
  }
  const key = next?.borrowKeys.shift()
  if (!next || key === undefined) return error
  next.loan = { from: next.asset, donors: donors.length, key, steps: borrowSteps(next.asset, donors, [key]) }
  return goOnLending(next, sliceMs) ?? error
}

/** A frame's worth of the slot `to` is being lent. */
function goOnLending(to: Borrower, ms: number): string | null {
  const loan = to.loan!
  try {
    const done = goOnFor(loan.steps, ms)
    if (done) { to.asset = done.value; to.loan = null }
    return null
  } catch (e) {
    to.loan = null
    return `lending ${loan.key} to ${to.id}: ${e instanceof Error ? e.message : String(e)}`
  }
}
