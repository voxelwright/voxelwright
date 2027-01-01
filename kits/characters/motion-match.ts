/**
 * Which recorded frame a body on its feet plays (#2498): motion matching over the player's motion set (`motion-set.ts`).
 *
 * The page moves the body: where it is, how fast it goes and where it is asked to go are not decided here. A few times a
 * second, and at once when what it is asked for changes, the set is searched for the frame whose pose is nearest to the
 * one playing and whose own next second goes nearest to where the body is about to go. Between searches the take plays on.
 * The drawn body turns as the recording turns, and may stand a little away from the page's body for as long as a planted
 * shoe needs it to; both are let back over a few tenths of a second.
 *
 * Lengths are cells, headings radians. In the set a heading is positive to the left; `yaw` (people.ts) is clockwise.
 */
import type { CharacterAsset, CharacterChannel, CharacterClip } from '../../engine/page/character-format.ts'
import { BENDS, CORNERS, pullsUp, setsOff } from '../../engine/page/people.ts'
import { forwardKinematics, limbRigFor } from './character-ik.ts'
import { rotationInto, type MotionSet, type MotionTake } from './motion-set.ts'

/** How far ahead the way is compared (seconds). */
const AHEAD = [0.2, 0.45, 0.8] as const
/** What a frame is known by: both toes and how they move, how the hips move, and the way at each of `AHEAD` with the facing there. */
const POSE = 15, SIZE = POSE + AHEAD.length * 4
/** What makes a difference of one in each: how far a toe is off (cells), how differently it goes and the hips go (cells a
 * second), how far off the way is at each of `AHEAD`, and the facing there. The same whatever a set holds, so that a set
 * without turns, say, does not make a turn worth everything. */
const SCALES = [
  ...Array(6).fill(3), ...Array(6).fill(32), 12, 12, 12,
  ...AHEAD.flatMap((sec) => [18 * sec, 18 * sec, 0.6, 0.6]),
] as readonly number[]

/** The set as a body's search needs it. */
export interface MotionIndex {
  readonly set: MotionSet
  /** `frames * SIZE`, scaled and weighted. */
  readonly features: Float32Array
  readonly scale: Float32Array
  /** The take of each frame, and whether one may be entered there. */
  readonly takeOf: Uint16Array
  readonly open: Uint8Array
  /** In a turn right round, where neither shoe stands for `GLIDES` frames or more: how many are left till one does. Elsewhere 0. */
  readonly waits: Uint8Array
  /** How fast the root goes at each frame, along x and z of its own facing (cells a second) and how fast it turns (to the left). */
  readonly goes: Float32Array
}

/** What the body is doing and is asked to do, in the world. */
export interface Bound {
  /** Where the page has it, and how fast it goes. */
  readonly x: number; readonly z: number
  readonly vx: number; readonly vz: number
  /** How fast it is asked to go, the way it is to face, and how quickly the page changes its speed (cells a second squared). */
  readonly goalX: number; readonly goalZ: number
  readonly yaw: number
  readonly quick: number
}

/** The pose a body is in when it comes from anything else: toes and hips in its own frame, with how they move. */
export type PoseNow = Float32Array

const wrap = (a: number) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/** Where the root of `take` is `ahead` frames on from its frame `i`: round again in a loop, straight on past an end. */
function rootAt(set: MotionSet, take: MotionTake, i: number, out: Float64Array): void {
  const { root } = set, last = take.count - 1
  let k = i, laps = 0
  if (take.loop && take.wrap) { laps = Math.floor(k / take.count); k -= laps * take.count }
  const past = Math.max(0, k - last)
  k = Math.min(k, last)
  const a = Math.floor(k), u = k - a, o = (take.first + a) * 3
  let x: number, z: number, h: number
  if (u > 0) {
    // (Between the last frame of a loop and its first again is where the loop says it stands then.)
    const n = a + 1 <= last ? [root[o + 3], root[o + 4], root[o + 5]] : take.wrap!
    x = root[o] + (n[0] - root[o]) * u; z = root[o + 1] + (n[1] - root[o + 1]) * u; h = root[o + 2] + wrap(n[2] - root[o + 2]) * u
  } else { x = root[o]; z = root[o + 1]; h = root[o + 2] }
  if (past > 0 && last > 0) {
    x += (root[o] - root[o - 3]) * past; z += (root[o + 1] - root[o - 2]) * past
  }
  for (let n = 0; n < laps; n++) {
    const [wx, wz, wh] = take.wrap!, c = Math.cos(wh), s = Math.sin(wh), nx = wx + c * x + s * z
    z = wz - s * x + c * z; x = nx; h += wh
  }
  out[0] = x; out[1] = z; out[2] = h
}
/** `to` as seen from `from`: right, back, and the turn to the left between them. */
function seenFrom(from: Float64Array, to: Float64Array, out: Float64Array): void {
  const dx = to[0] - from[0], dz = to[1] - from[1], c = Math.cos(from[2]), s = Math.sin(from[2])
  out[0] = c * dx - s * dz; out[1] = s * dx + c * dz; out[2] = wrap(to[2] - from[2])
}

/** The set's takes as clips of `asset`, in place: what they stand on is the body's own place. */
export function clipsOf(asset: CharacterAsset, set: MotionSet): CharacterClip[] {
  // (A rig's own names begin with whose they are, `mixamorig` or that with a colon: the set's do not.)
  const bare = (name: string) => name.replace(/^.*?mixamorig\d*:?/, ''), hips = asset.bones.hips
  const nodeOf = set.joints.map((name) => {
    const node = asset.jointNodes.find((n) => bare(asset.nodes[n].name) === bare(name))
    if (node === undefined) throw new Error(`the motion set turns ${name}, and ${asset.name} has no such joint`)
    return node
  })
  // The hips' own parents stand still: what takes a place in the model into theirs.
  const n = asset.nodes.length, t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), wm = new Float32Array(n * 16)
  asset.nodes.forEach((node, i) => { t.set(node.translation, i * 3); r.set(node.rotation, i * 4); s.set(node.scale, i * 3) })
  forwardKinematics(asset, t, r, s, wm)
  const parent = asset.nodes[hips].parent, p = parent < 0 ? asset.rootNorm : wm.subarray(parent * 16, parent * 16 + 16)
  const into = inverseOf(p)
  return set.takes.map((take) => {
    const extra = take.loop ? 1 : 0, count = take.count + extra, times = new Float32Array(count), channels: CharacterChannel[] = []
    for (let i = 0; i < count; i++) times[i] = i / set.fps
    const at = new Float32Array(count * 3)
    for (let i = 0; i < count; i++) {
      const o = (take.first + i % take.count) * 3, [x, y, z] = [set.hips[o], set.hips[o + 1], set.hips[o + 2]]
      for (let k = 0; k < 3; k++) at[i * 3 + k] = into[k] * x + into[4 + k] * y + into[8 + k] * z + into[12 + k]
    }
    channels.push({ node: hips, path: 'translation', interpolation: 'LINEAR', times, values: at })
    nodeOf.forEach((node, j) => {
      const values = new Float32Array(count * 4)
      for (let i = 0; i < count; i++) {
        rotationInto(set, take.first + i % take.count, j, values, i * 4)
        if (i > 0 && values[i * 4] * values[i * 4 - 4] + values[i * 4 + 1] * values[i * 4 - 3] + values[i * 4 + 2] * values[i * 4 - 2] + values[i * 4 + 3] * values[i * 4 - 1] < 0) for (let k = 0; k < 4; k++) values[i * 4 + k] *= -1
      }
      channels.push({ node, path: 'rotation', interpolation: 'LINEAR', times, values })
    })
    return { name: MOTION_CLIP + take.name, duration: (count - 1) / set.fps, channels }
  })
}

function inverseOf(m: ArrayLike<number>): Float64Array {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]]
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g), k = 1 / det
  const o = new Float64Array(16)
  o[0] = (e * i - f * h) * k; o[4] = (c * h - b * i) * k; o[8] = (b * f - c * e) * k
  o[1] = (f * g - d * i) * k; o[5] = (a * i - c * g) * k; o[9] = (c * d - a * f) * k
  o[2] = (d * h - e * g) * k; o[6] = (b * g - a * h) * k; o[10] = (a * e - b * d) * k
  for (let r = 0; r < 3; r++) o[12 + r] = -(o[r] * m[12] + o[4 + r] * m[13] + o[8 + r] * m[14])
  o[15] = 1
  return o
}

/** A figure that wears a motion set: its takes are its clips from `first` on. */
export interface WornMotion { readonly first: number; readonly index: MotionIndex }
export type MotionAsset = CharacterAsset & { readonly motion?: WornMotion }
/** What the names of a set's takes begin with among a figure's clips: no emotes, and nobody else's to borrow. */
export const MOTION_CLIP = 'motion:'
export const motionOf = (asset: CharacterAsset): WornMotion | undefined => (asset as MotionAsset).motion

/** `asset` with `clips`, the takes of `index`'s set on its rig, among its own. */
export const withMotion = (asset: CharacterAsset, clips: readonly CharacterClip[], index: MotionIndex): MotionAsset =>
  ({ ...asset, clips: [...asset.clips, ...clips], motion: { first: asset.clips.length, index } }) as MotionAsset
/** `asset`, of the rig `set` was made for, with its takes: all at once (the page goes a take a frame, `motion-wear.ts`). */
export function wearMotion(asset: CharacterAsset, set: MotionSet, pose: Sampler): MotionAsset {
  const clips = clipsOf(asset, set), work = indexMotion(asset, set, clips, pose)
  for (;;) { const { done, value } = work.next(); if (done) return withMotion(asset, clips, value) }
}
/** Poses a clip at a time into local places, turns and sizes (`sampleClipPose`). */
export type Sampler = (asset: CharacterAsset, clip: CharacterClip, time: number, t: Float32Array, r: Float32Array, s: Float32Array) => void

/** Reads what every frame is known by, a take at a step. `size`: how much longer this rig's stride is than the one's the set was made for. */
export function* indexMotion(asset: CharacterAsset, set: MotionSet, clips: readonly CharacterClip[], pose: Sampler, size = 1): Generator<void, MotionIndex> {
  const n = set.frames, nodes = asset.nodes.length, rig = limbRigFor(asset)
  const t = new Float32Array(nodes * 3), r = new Float32Array(nodes * 4), s = new Float32Array(nodes * 3), wm = new Float32Array(nodes * 16)
  const toes = new Float32Array(n * 6), raw = new Float32Array(n * SIZE), takeOf = new Uint16Array(n), open = new Uint8Array(n), waits = new Uint8Array(n), goes = new Float32Array(n * 3)
  const from = new Float64Array(3), to = new Float64Array(3), seen = new Float64Array(3)
  for (const [k, take] of set.takes.entries()) {
    yield
    for (let i = 0; i < take.count; i++) {
      const f = take.first + i
      pose(asset, clips[k], i / set.fps, t, r, s)
      forwardKinematics(asset, t, r, s, wm)
      for (const [a, node] of [[0, rig.toeL], [3, rig.toeR]] as const) for (let c = 0; c < 3; c++) toes[f * 6 + a + c] = wm[node * 16 + 12 + c]
      takeOf[f] = k
      open[f] = !take.loop && i > take.count - 8 ? 0 : 1
    }
    // (Where a take that is no loop stands still for all of the second to come, an idle stands better: its end was gone back to over and over.)
    if (!take.loop) for (let i = 0; i < take.count; i++) {
      rootAt(set, take, i, from); rootAt(set, take, Math.min(take.count - 1, i + AHEAD[AHEAD.length - 1] * set.fps), to)
      if (Math.hypot(to[0] - from[0], to[1] - from[1]) < STANDS && Math.abs(wrap(to[2] - from[2])) < 0.05) open[take.first + i] = 0
    }
    if (take.tags.includes('turn') && take.tags.includes('180')) for (let i = 0, n = 0; i < take.count; i = n + 1) {
      for (n = i; n < take.count && !set.contacts[take.first + n];) n++
      if (n - i >= GLIDES && n < take.count) for (let k = i; k < n; k++) waits[take.first + k] = n - k
    }
    for (let i = 0; i < take.count; i++) {
      const f = take.first + i, o = f * SIZE
      // How it moves is between the frames to each side (round again in a loop).
      const a = take.loop ? (i - 1 + take.count) % take.count : Math.max(0, i - 1), b = take.loop ? (i + 1) % take.count : Math.min(take.count - 1, i + 1)
      const by = set.fps / (take.loop ? 2 : Math.max(1, b - a))
      const back = take.loop ? i - 1 : a, on = take.loop ? i + 1 : b
      if (back < 0) { rootAt(set, take, i + take.count - 1, from); rootAt(set, take, i + take.count + 1, to) } else { rootAt(set, take, back, from); rootAt(set, take, on, to) }
      seenFrom(from, to, seen)
      const vx = seen[0] * by * size, vz = seen[1] * by * size, turns = seen[2] * by
      goes[f * 3] = vx; goes[f * 3 + 1] = vz; goes[f * 3 + 2] = turns
      for (let c = 0; c < 6; c++) {
        raw[o + c] = toes[f * 6 + c]
        // (Over the ground, so that a planted shoe is known by its standing still.)
        const x = toes[f * 6 + (c < 3 ? 0 : 3)], z = toes[f * 6 + (c < 3 ? 2 : 5)]
        const carried = c % 3 === 0 ? vx + turns * z : c % 3 === 2 ? vz - turns * x : 0
        raw[o + 6 + c] = (toes[(take.first + b) * 6 + c] - toes[(take.first + a) * 6 + c]) * by + carried
      }
      raw[o + 12] = vx; raw[o + 13] = (set.hips[(take.first + b) * 3 + 1] - set.hips[(take.first + a) * 3 + 1]) * by; raw[o + 14] = vz
      rootAt(set, take, i, from)
      AHEAD.forEach((sec, w) => {
        rootAt(set, take, i + sec * set.fps, to)
        seenFrom(from, to, seen)
        raw.set([seen[0] * size, seen[1] * size, -Math.sin(seen[2]), -Math.cos(seen[2])], o + POSE + w * 4)
      })
    }
  }
  const scale = Float32Array.from(SCALES, (v) => 1 / v)
  for (let f = 0; f < n; f++) for (let d = 0; d < SIZE; d++) raw[f * SIZE + d] *= scale[d]
  return { set, features: raw, scale, takeOf, open, waits, goes }
}

/** So many frames with no shoe down are no stride: the longest flight of a sprint is four. */
const GLIDES = 6
/** A take that gets no further than this in the second to come stands (cells). */
const STANDS = 0.6
/** How much of a full run (70 cells a second) a body standing still already counts as going, when ways are told apart. */
const NEAR = 0.3
/** How often the set is searched while nothing changes, and the least time between two searches (seconds). */
const SEARCH = 0.1, SEARCH_LEAST = 0.05
/** What is asked has changed when the speed asked for did by this much (cells a second), or its way by this (radians). */
const CHANGED = 9
/** A take turns a sprinting body back if it goes this fast where it comes in (cells a second) and comes round this far (radians) in this long (seconds).
 * 50 is 5 m/s: sprint turns come in at about 7, jog turns at under 4. A jog turn is left out: it can put its shoe down within a frame or two, with the
 * hips far lower than the jog had them, and a blend that short dropped them 14 cm in three frames (#2962). */
const BACK_FROM = 50, BACK_BY = 1.6, BACK_IN = 0.6
/** How much nearer another frame has to be than going on is. */
const STAYS = 0.86, STAYS_BY = 0.8
/** How much more where a planted shoe is counts than where a swinging one is. */
const PLANTED = 1.5
/** A frame this near to the one playing is the one playing (frames). */
const SAME = 9
/** How far the drawn body may stand from the page's (cells), and how fast it is let back (a second). */
export const STRAYS = 2.4
const RETURNS = 3.2, RETURNS_STANDING = 1.6
/** A body comes round to a new way as a person does, not at once: this share of what is left a second, and never quicker than this (radians a second). */
const ROUND = 5, ROUND_MOST = 6.6
/** The drawn facing goes to that beside the recording's own turning (a second), and is never further from it than this. */
const TURNS = 2, TURNS_MOST = 1.2
/** Told to turn right round (radians), it goes by whichever side the feet are ready for. */
const ABOUT = 2.5
const comesRound = (left: number, dt: number) => Math.sign(left) * Math.min(Math.abs(left) * (1 - Math.exp(-dt * ROUND)), ROUND_MOST * dt)
/** A recording is played this much slower or faster to keep up with the body. */
const SLOWEST = 0.8, FASTEST = 1.25

export interface Matched {
  /** Index into the set's takes, and the seconds into it. */
  take: number
  time: number
  rate: number
  /** Counts the times another take, or another place in it, was gone to. */
  cuts: number
  /** The way the drawn body faces (as `Person.yaw`), and how far it stands from the page's. */
  yaw: number
  offX: number; offZ: number
  /** Which part of which shoe carries (`Contact`). */
  contacts: number
  /** From the last cut, how soon the take puts its next shoe down (seconds), if it turns a sprinting body back; else Infinity. */
  lands: number
}

export interface Matcher {
  readonly index: MotionIndex
  readonly now: Matched
  /** A frame of `dt` seconds of the body's own time. `from`: the pose it has now, when it comes from anything but this. */
  step(dt: number, body: Bound, from?: { pose: PoseNow; yaw: number }): Matched
  /** What it stands on has carried it round by `turn` (radians) to where the body now is: all it does goes with it. */
  carried(turn: number, body: Pick<Bound, 'x' | 'z' | 'yaw'>): void
  /** The cost of what plays and of the best there was at the last search, for looking at. */
  readonly cost: { stay: number; best: number; name: string }
}

/** The seven numbers of `PoseNow` twice over and the hips' three: what `indexMotion` calls a frame's pose. */
export const POSE_SIZE = POSE

export function createMatcher(index: MotionIndex): Matcher {
  const { set, features, scale, takeOf, open, waits, goes } = index, D = SIZE
  const query = new Float32Array(D), minds = new Float32Array(D).fill(1), cost = { stay: 0, best: 0, name: '' }
  const now: Matched = { take: 0, time: 0, rate: 1, cuts: 0, yaw: 0, offX: 0, offZ: 0, contacts: 0, lands: Infinity }
  // `aim`: the way the body faces as it comes round (it may be more than half a turn from the one asked for: it goes by that side).
  let since = Infinity, goalX = 0, goalZ = 0, goalYaw = 0, x = 0, z = 0, on = false, aim = 0, left = 0
  const frameNow = () => { const take = set.takes[now.take], f = Math.round(now.time * set.fps); return take.first + (take.loop ? f % take.count : Math.min(take.count - 1, f)) }

  /** `lands`, for the frame that now plays. */
  const landsIn = () => {
    const f = frameNow(), take = set.takes[now.take], end = take.first + take.count, { contacts } = set
    let round = 0
    for (let g = f; g < Math.min(end, f + BACK_IN * set.fps); g++) round += goes[g * 3 + 2] / set.fps
    if (Math.abs(round) < BACK_BY || Math.hypot(goes[f * 3], goes[f * 3 + 1]) < BACK_FROM) return Infinity
    for (let g = f + 1; g < end; g++) for (const shoe of [3, 12]) if (contacts[g] & shoe && !(contacts[g - 1] & shoe)) return (g - f) / set.fps
    return Infinity
  }

  /** Where the body will be and face at each of `AHEAD`, as the drawn body sees it. */
  const foresee = (b: Bound, round: number) => {
    const c = Math.cos(now.yaw), s = Math.sin(now.yaw)
    let vx = b.vx, vz = b.vz, px = 0, pz = 0, yaw = aim, to = round, t = 0
    const h = 1 / 30, wants = Math.hypot(b.goalX, b.goalZ), has = Math.hypot(b.vx, b.vz), legged = b.quick < 130
    // (Turned back on itself, or told off all its grip, it changes as quickly as it can; else as legs do.)
    const back = b.goalX * b.vx + b.goalZ * b.vz < -has * wants * 0.3, rate = (far: number) => !legged || back && far > wants ? b.quick : wants > has || back ? setsOff(far) : pullsUp(far)
    // A cell a second is much to a body standing and nothing to one that runs: how far off a way is goes by how fast it is.
    const near = 1 / (NEAR + Math.max(Math.hypot(b.vx, b.vz), Math.hypot(b.goalX, b.goalZ)) / 70)
    minds[12] = minds[14] = near ** 2
    // A shoe that carries the body stays where it is: another recording has to have it there too.
    for (const [a, on] of [[0, now.contacts & 3], [3, now.contacts & 12]] as const) minds[a] = minds[a + 2] = on ? PLANTED : 1
    // (How fast the body goes is the page's, whatever has been playing.)
    query[12] = (c * b.vx + s * b.vz) * scale[12]; query[14] = (-s * b.vx + c * b.vz) * scale[14]
    AHEAD.forEach((until, w) => {
      while (t < until - 1e-6) {
        const v = Math.hypot(vx, vz), bend = wants > 1 && v > BENDS.from && legged ? wrap(Math.atan2(b.goalZ, b.goalX) - Math.atan2(vz, vx)) : 0
        if (Math.abs(bend) > 0.02 && Math.abs(bend) < BENDS.most) {
          // Swinging round at a run, as the page takes it: no slower for that, by so much at once.
          const to = Math.atan2(vz, vx) + Math.sign(bend) * Math.min(Math.abs(bend), CORNERS / v * h), on = v < wants ? Math.min(wants, v + setsOff(wants - v) * h) : Math.max(wants, v - pullsUp(v - wants) * h)
          vx = Math.cos(to) * on; vz = Math.sin(to) * on
        } else {
          const dx = b.goalX - vx, dz = b.goalZ - vz, far = Math.hypot(dx, dz), k = far > 0 ? Math.min(1, rate(far) * h / far) : 0
          vx += dx * k; vz += dz * k
        }
        px += vx * h; pz += vz * h
        const by = comesRound(to, h)
        yaw += by; to -= by
        t += h
      }
      // Right and back of the drawn body: `yaw` is clockwise from -z.
      const o = POSE + w * 4, turn = wrap(yaw - now.yaw)
      minds[o] = minds[o + 1] = near ** 2
      query[o] = (c * px + s * pz) * scale[o]; query[o + 1] = (-s * px + c * pz) * scale[o + 1]
      query[o + 2] = Math.sin(turn) * scale[o + 2]; query[o + 3] = -Math.cos(turn) * scale[o + 3]
    })
  }
  const costOf = (f: number, most: number) => {
    let sum = 0
    // The way first: it tells the most apart soonest.
    for (let d = D - 1, o = f * D; d >= 0; d--) { const v = features[o + d] - query[d]; sum += v * v * minds[d]; if (sum > most) return sum }
    return sum
  }

  return {
    index, now, cost,
    carried(turn, b) {
      x = b.x; z = b.z
      if (!turn) return
      const c = Math.cos(turn), s = Math.sin(turn), { offX, offZ } = now
      now.offX = c * offX - s * offZ; now.offZ = s * offX + c * offZ
      now.yaw = wrap(now.yaw + turn); aim = wrap(aim + turn); goalYaw = wrap(goalYaw + turn)
      const gx = goalX; goalX = c * gx - s * goalZ; goalZ = s * gx + c * goalZ
    },
    step(dt, b, from) {
      if (from || !on) {
        now.yaw = aim = from?.yaw ?? b.yaw; goalYaw = b.yaw; left = wrap(b.yaw - aim); now.offX = now.offZ = 0
        x = b.x; z = b.z; since = Infinity; on = true
      }
      const take0 = set.takes[now.take], f0 = frameNow()
      if (dt > 0 && !from) {
        // The recording's own going, in the world: what the drawn body does by itself, against what the page's did.
        const speed = Math.hypot(goes[f0 * 3], goes[f0 * 3 + 1]), body = Math.hypot(b.vx, b.vz)
        now.rate = speed > 6 && body > 6 ? clamp(body / speed, SLOWEST, FASTEST) : 1
        const c = Math.cos(now.yaw), s = Math.sin(now.yaw), gx = goes[f0 * 3], gz = goes[f0 * 3 + 1], by = dt * now.rate
        now.offX += (c * gx - s * gz) * by - (b.x - x)
        now.offZ += (s * gx + c * gz) * by - (b.z - z)
        const back = Math.exp(-dt * (body > 4 ? RETURNS : RETURNS_STANDING)), far = Math.hypot(now.offX, now.offZ) * back, k = far > STRAYS ? STRAYS / far : 1
        now.offX *= back * k; now.offZ *= back * k
        now.yaw -= goes[f0 * 3 + 2] * by
        const by2 = comesRound(left, dt)
        aim = wrap(aim + by2); left -= by2
        const turn = wrap(aim - now.yaw), eased = turn * (1 - Math.exp(-dt * TURNS))
        const was = now.yaw, on = now.contacts & 15, l = on & 3 ? 1 : 0, r = on & 12 ? 1 : 0
        now.yaw = wrap(Math.abs(turn - eased) > TURNS_MOST ? aim - Math.sign(turn) * TURNS_MOST : now.yaw + eased)
        if (l + r) {
          // Turned about the shoe that carries it, not about its own middle: that shoe stays where it is.
          const o = f0 * D, tx = (features[o] * l + features[o + 3] * r) / (l + r) / scale[0], tz = (features[o + 2] * l + features[o + 5] * r) / (l + r) / scale[2]
          const c1 = Math.cos(was), s1 = Math.sin(was), c2 = Math.cos(now.yaw), s2 = Math.sin(now.yaw)
          now.offX += (c1 - c2) * tx - (s1 - s2) * tz; now.offZ += (s1 - s2) * tx + (c1 - c2) * tz
        }
        now.time += by
        if (take0.loop) now.time %= take0.count / set.fps
      }
      x = b.x; z = b.z
      since += dt
      const ended = !take0.loop && now.time * set.fps >= take0.count - 2
      // The way asked for goes on by the side it was going round by, unless it has gone past it.
      const news = wrap(b.yaw - goalYaw)
      left += news; goalYaw = b.yaw
      if (Math.abs(left) > Math.PI + 0.4) left = wrap(left)
      const changed = Math.hypot(b.goalX - goalX, b.goalZ - goalZ) > CHANGED || Math.abs(news) > 0.5
      if (from || ended || since >= SEARCH || changed && since >= SEARCH_LEAST) {
        since = 0; goalX = b.goalX; goalZ = b.goalZ
        const f = frameNow()
        if (from) for (let d = 0; d < POSE; d++) query[d] = from.pose[d] * scale[d]
        else for (let d = 0; d < POSE; d++) query[d] = features[f * D + d]
        let best = Infinity, at = -1, stay = Infinity
        // (A sprinting body that is turning right round does not leave for where it would wait longer for a shoe than it does by staying: it left
        // one turn just as its shoe came down, and glided on through another, #2962.)
        const wait = !from && ['turn', 'sprint', '180'].every((tag) => take0.tags.includes(tag)) ? Math.max(1, waits[f]) : Infinity
        const search = (round: number) => {
          foresee(b, round)
          const own = from || ended ? Infinity : costOf(f, Infinity)
          let least = own === Infinity ? Infinity : own * STAYS - STAYS_BY, found = -1
          for (let g = 0; g < set.frames; g++) {
            if (!open[g] || waits[g] > wait || Math.abs(g - f) < SAME && takeOf[g] === now.take && !from && !ended) continue
            const v = costOf(g, least)
            if (v < least) { least = v; found = g }
          }
          if (least < best) { best = least; at = found; stay = own; left = round }
        }
        search(left)
        if (Math.abs(left) > ABOUT && Math.abs(news) > 0.5) search(left - Math.sign(left) * Math.PI * 2)
        cost.stay = stay; cost.best = at < 0 ? stay : best
        if (at >= 0) {
          now.take = takeOf[at]; now.time = (at - set.takes[now.take].first) / set.fps; now.cuts++; now.lands = landsIn()
        } else if (ended) now.time = (take0.count - 1) / set.fps
        cost.name = set.takes[now.take].name
      }
      now.contacts = set.contacts[frameNow()]
      return now
    },
  }
}
