// What the solver tells whoever draws (#146), read from the words the core writes (bodies.rs):
// cells taken out of the world or put back, bodies born, bodies come to rest, dust, and where
// every body is now.
import { DISPLAY_CUT } from './wasm.ts'
import { POSE_RECORD_WORDS, POSE_TAG, unpackPoseWords, type RagdollPoseRecord } from './ragdoll-bridge.ts'

export type { RagdollPoseRecord } from './ragdoll-bridge.ts'

/** A body as it came loose: its outside as faces (the core's `support::faces`), its size, its middle of mass from its own low corner, and where that corner was. */
export interface Born {
  id: number; cells: number; size: [number, number, number]; com: [number, number, number]; low: [number, number, number]; faces: Uint32Array<ArrayBuffer>
  /** A living thing cut, living on (#332): drawn as its own cells, never its fine look of the whole of it. The core
   * says it on every birth of the thing (the top bit of its count of cells), so the latest birth of an id decides. */
  carved?: boolean
  /** Four words for each face (two words of `faces`), one a corner: its smooth normal and how open it is there (fine.ts `facesWithSmooth`, #38). None for the core's bodies. */
  smooth?: Uint32Array<ArrayBuffer>
}
/** Where a body is: its middle of mass in the world's finest cells, and its turn as a quaternion (x, y, z, w). */
export interface Placed { id: number; pos: [number, number, number]; rot: [number, number, number, number] }
export interface Told {
  /** Rows (`boxes` omitted: 5 words each) or 3D boxes (`boxes: true`: 7 words each) of cells set or emptied, in the order to apply them. */
  edits: { runs: Int32Array<ArrayBuffer>; box: [number, number, number, number, number, number]; boxes?: true; displayCut?: true; /** Owned solver edit serials absorbed into batched SBV rubble immediately before this edit (#1778). */ serialBefore?: number }[]
  /** Owned solver edit serials absorbed into batched SBV rubble after the last ordinary edit in this answer (#1778). */
  serialSkips: number
  born: Born[]
  /** Bodies that are cells again, and where they lay. */
  gone: Placed[]
  dust: { at: [number, number, number]; kind: number; amount: number }[]
  /** Bodies that broke: they are no more, and what they broke into has been born. A body cut and living on is not
   * told here: it is born again under its own id, and the page draws it anew (#332). */
  broke: number[]
  /** Where it burns, if the fire was moved on: some of the burning cells (x, y, z each, the world's finest cells). */
  fire: Float32Array<ArrayBuffer> | null
  moves: Placed[]
  /** Water that flows, if it moved: the window and the height of its top over each column (the core's water.rs `tell`). */
  water: Uint32Array<ArrayBuffer> | null
  /** Blasts the solver set off itself (something that goes up when hit went up): where, and how big, for their fire and smoke. The cells they emptied come as edits. */
  bursts: { at: [number, number, number]; radius: number }[]
  /** What struck what (#245), the hardest few of the call: for sound, and for whoever wants to know what a thing ran into. */
  struck: Struck[]
  /** Loose cells cut by tyres or bodywork. Borrowed batches of driver id, x, y, z and original kind. */
  ploughed: Int32Array[]
  /** Someone's body born (#264): its id, its size in cells and its middle of mass from its own low corner. It is in `moves` as every body is, and drawn by whoever draws people. */
  figures: { id: number; size: [number, number, number]; com: [number, number, number] }[]
  /** How each living thing that is awake is doing (#245): its speed along its front (cells a second), how many feet are on the ground, how many touches it had in the last step, what it is told, whether it is in the air, and vehicle boost/burnout state (#28). */
  live: { id: number; speed: number; /** Ground speed in cells/s for rolling vehicles, including sideways motion. */ horizontalSpeed?: number; roadPulse?: number; feet: number; touches: number; go: number; turn: number; rise: number; aloft: boolean; boosting: boolean; launching: boolean; needsRepair: boolean; /** A kept vehicle (#704, a racer's car) that took a blow that would have broken it: whole, waiting to be put back. */ wrecked: boolean; boost: number; burnout: number; detachedWheels: number; /** How much of a rolling vehicle's crumple reserve is spent, 0 to 1 in fifteenths (#704): at 1 the next substantial blow breaks it. */ wear: number; /** For a walker, the turn from its own upright to the world's (x, y, z, w): no turn unless its down is not the world's. For a rolling vehicle it is not a turn: `frame[0]` is the front wheels' steering angle in radians (#333) and the rest is `[0, 0, 1]`. */ frame: [number, number, number, number] }[]
  /** What the tyres of each car someone drives did since the last answer (`WHEELS`, #2017). Borrowed words, one car each: `readWheels` (living/tyres.ts) reads them. */
  wheels: { id: number; words: Uint32Array<ArrayBuffer> }[]
  /** What the body of each car someone drives rubs along (`SCRAPE`, #2017): where, how fast it slides there (cells/s), how much speed that takes (cells/s²), and the kind it rubs on. Told for as long as it goes on. */
  scrapes: { id: number; at: [number, number, number]; slid: number; drag: number; kind: number }[]
  /** Active ragdoll 13-bone poses (`POSE = 14`, #166): `ragdollId: u32` followed by 17 `u32` words holding the 67-byte smallest-three packed pose from `ragdoll.rs`. */
  poses: RagdollPoseRecord[]
  /** Additive fine-skin clip / breakaway panel / wreck hulk records (`SKIN_CLIP = 16`, #584). */
  skinClips: SkinClip[]
  /**
   * Street lamps, stop signs and poles that came down whole (`FELLED = 18`, #1450, the core's knock.rs), each told after
   * the body it goes as was born: what it was (bay/furniture.rs), its foot's cell, which way it faced (x, z) and what did
   * it: 1 a car, 2 a blast, 4 a cut.
   * With 512 in `how` it is a street tree (the core's timber.rs, fallen-trees.ts): `what` is the tree's ID, `toward` how high it
   * was parted and how much of its stem stands, in cells, and a body of 0 that it went with none.
   */
  felled: { id: number; what: number; at: [number, number, number]; toward: [number, number]; how: number }[]
}
/**
 * Fine-skin clip record emitted by `bodies/mod.rs` (`SKIN_CLIP = 16`, #584):
 * fixed 17-word header `[childId, parentId, offX, offY, offZ, sx, sy, sz, cutKind, p0..p7]`
 * followed by `ceil((sx * sy * sz) / 32)` packed occupancy mask words (bit `x + sx * (z + sz * y)` = 1 when solid).
 * `cutKind`: `0 = mask_only`, `1 = sphere(cx, cy, cz, r)`, `2 = plane(px, py, pz, nx, ny, nz, halfThick)`,
 * `3 = capsule(ax, ay, az, bx, by, bz, r)`, `4 = wreck_hulk(lost_panel_bits, tx, ty, tz)` (`t` points at the blast, in the car's own axes; 0 for none), `5 = breakaway_panel(panel_id, remove_from_parent_flag)`.
 */
export interface SkinClip {
  childId: number
  parentId: number
  off: [number, number, number]
  size: [number, number, number]
  cutKind: number
  params: [number, number, number, number, number, number, number, number]
  mask: Uint32Array<ArrayBuffer>
}
export const SKIN_CLIP_TAG = 16
/**
 * One thing meeting another: `a` the body that struck, `b` the body struck or 0 for the standing world; where (the
 * world's finest cells); how fast the two were closing (cells a second: 10 is 1 m/s); how hard (weight times the
 * speed lost); the kind of each at the touch (`kind & 15` is the material); and flags: 1 `a` is a living thing,
 * 2 `b` is, 4 the blow broke something, 8 `a` is a figure (person), 16 `b` is a figure, 32 the car's underside took a normal road load, 64 a post knocked down by the car,
 * 128 vehicle `a` still feels a harder blow than this one, 256 the same for `b`. Things resting on each other are not told.
 * `took` is what the meeting did to the speed of each (cells a second, #2017): two things may close fast and touch by a
 * corner, and `speed` is then no measure of the blow. `way` is the way `a` was pushed, one long, and `b` the other way.
 * Someone else's server from before these two sends ten words: there `took` is how fast they closed, and `way` nothing.
 */
export const STRUCK_FIGURE_MASK = 24
export const STRUCK_ROAD_LOAD = 32
/** The first impact to fell a breakaway post. */
export const STRUCK_POST = 64
/** For `a` and for `b`: a vehicle that still feels a harder blow than this one, so this is the aftermath of a crash already told. */
export const STRUCK_AGAIN: readonly [number, number] = [128, 256]
export interface Struck { a: number; b: number; at: [number, number, number]; speed: number; push: number; kindA: number; kindB: number; flags: number; took: [number, number]; way: [number, number, number] }

/** What `STRUCK` was before `took` and `way` (#2017). */
const STRUCK_SHORT = 10
const EDIT = 1, DUST = 4, BURST = 9, FIGURE = 12, POSE = POSE_TAG, EDIT_BOXES = 15, SKIN_CLIP = SKIN_CLIP_TAG, FELLED = 18, PLOUGH = 19, EDIT_SKIP = 20
/** The records a server parts and joins for a reader that is behind (serve/newest.mjs). */
export const BORN = 2, GONE = 3, MOVES = 5, BROKE = 6, FIRE = 7, FLOW = 8, STRUCK = 10, LIVE = 11, WHEELS = 21, SCRAPE = 22, DRAWN = 23
const SKIN_CLIP_HEADER = 17, SKIN_CLIP_MAX_DIM = 256, SKIN_CLIP_MAX_WORDS = SKIN_CLIP_HEADER + Math.ceil((SKIN_CLIP_MAX_DIM * SKIN_CLIP_MAX_DIM * SKIN_CLIP_MAX_DIM) / 32)

/** The fewest words a record of each kind holds, and for kinds with repeated trailing items, each item's word stride. */
const LEAST: Record<number, number> = { [EDIT]: 6, [EDIT_BOXES]: 6, [DISPLAY_CUT]: 6, [BORN]: 11, [GONE]: 8, [DUST]: 5, [BROKE]: 1, [FIRE]: 1, [FLOW]: 0, [BURST]: 4, [STRUCK]: 15, [LIVE]: 0, [FIGURE]: 7, [MOVES]: 0, [POSE]: POSE_RECORD_WORDS, [SKIN_CLIP]: SKIN_CLIP_HEADER, [FELLED]: 8, [PLOUGH]: 5, [EDIT_SKIP]: 0, [WHEELS]: 0, [SCRAPE]: 0, [DRAWN]: 0 }
const STRIDE: Record<number, number> = { [EDIT]: 5, [EDIT_BOXES]: 7, [DISPLAY_CUT]: 7, [BORN]: 2, [FIRE]: 3, [LIVE]: 12, [MOVES]: 8, [POSE]: POSE_RECORD_WORDS, [PLOUGH]: 5, [WHEELS]: 14, [SCRAPE]: 7, [DRAWN]: 10 }
/** Whether a record of `n` words at `at` lies inside the words and is the shape its kind says. Unknown kinds only need to fit. */
export function fits(tag: number, n: number, at: number, length: number, words?: Uint32Array): boolean {
  if (!Number.isInteger(n) || at > length || n > length - at) return false
  const least = LEAST[tag] ?? 0
  if (n < least) return tag === STRUCK && n === STRUCK_SHORT
  if ((tag === EDIT || tag === EDIT_BOXES || tag === DISPLAY_CUT) && n === least) return false
  if (tag === SKIN_CLIP) {
    if (n > SKIN_CLIP_MAX_WORDS) return false
    if (words) {
      const sx = words[at + 5], sy = words[at + 6], sz = words[at + 7]
      if (sx > SKIN_CLIP_MAX_DIM || sy > SKIN_CLIP_MAX_DIM || sz > SKIN_CLIP_MAX_DIM) return false
      if (n !== SKIN_CLIP_HEADER + Math.ceil((sx * sy * sz) / 32)) return false
    }
    return true
  }
  const stride = STRIDE[tag]
  return !stride || (n - least) % stride === 0
}

/**
 * The records that say how things are now. A shared world's server sends them on and never logs them (world.mjs): whoever joins
 * later is told how things are then. What is logged is kept for good, and is told again to each who joins.
 */
export const PASSING: ReadonlySet<number> = new Set([MOVES, FIRE, FLOW, STRUCK, LIVE, WHEELS, SCRAPE, DRAWN])

/** Reusable scratch holder for `readInto`, keeping per-frame `moves` decoding allocation-free (#330). */
export interface ToldScratch {
  told: Told
  movePool: Placed[]
}

export function createToldScratch(): ToldScratch {
  return {
    told: { edits: [], serialSkips: 0, born: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], ploughed: [], live: [], figures: [], wheels: [], scrapes: [], poses: [], skinClips: [], felled: [] },
    movePool: [],
  }
}

export function readInto(words: Uint32Array<ArrayBuffer>, scratch: ToldScratch): Told {
  const f = new Float32Array(words.buffer, words.byteOffset, words.length), i32 = new Int32Array(words.buffer, words.byteOffset, words.length)
  const told = scratch.told, movePool = scratch.movePool
  told.edits.length = 0; told.serialSkips = 0; told.born.length = 0; told.gone.length = 0; told.dust.length = 0; told.broke.length = 0
  told.fire = null; told.moves.length = 0; told.water = null; told.bursts.length = 0; told.struck.length = 0; told.ploughed.length = 0
  told.live.length = 0; told.figures.length = 0; told.wheels.length = 0; told.scrapes.length = 0; told.poses.length = 0; told.skinClips.length = 0; told.felled.length = 0
  let moveCount = 0, pendingSerialSkips = 0
  const placed = (at: number): Placed => ({ id: words[at], pos: [f[at + 1], f[at + 2], f[at + 3]], rot: [f[at + 4], f[at + 5], f[at + 6], f[at + 7]] })
  for (let i = 0; i + 2 <= words.length;) {
    const tag = words[i], n = words[i + 1], at = i + 2
    // A record that would run past the words, or is shorter than its kind's fixed part, or not whole strides of it, is
    // not one (#81): reading stops there with what was read. Words from another's server must not freeze the tab.
    if (!fits(tag, n, at, words.length, words)) break
    if (tag === EDIT_SKIP) pendingSerialSkips++
    else if (tag === EDIT) { told.edits.push({ box: [i32[at], i32[at + 1], i32[at + 2], i32[at + 3], i32[at + 4], i32[at + 5]], runs: i32.slice(at + 6, at + n), ...(pendingSerialSkips ? { serialBefore: pendingSerialSkips } : {}) }); pendingSerialSkips = 0 }
    else if (tag === EDIT_BOXES || tag === DISPLAY_CUT) { told.edits.push({ box: [i32[at], i32[at + 1], i32[at + 2], i32[at + 3], i32[at + 4], i32[at + 5]], runs: i32.slice(at + 6, at + n), boxes: true, ...(tag === DISPLAY_CUT ? { displayCut: true as const } : {}), ...(pendingSerialSkips ? { serialBefore: pendingSerialSkips } : {}) }); pendingSerialSkips = 0 }
    else if (tag === BORN) told.born.push({ id: words[at], cells: words[at + 1] & 0x7fffffff, carved: words[at + 1] >>> 31 === 1, size: [words[at + 2], words[at + 3], words[at + 4]], com: [f[at + 5], f[at + 6], f[at + 7]], low: [i32[at + 8], i32[at + 9], i32[at + 10]], faces: words.slice(at + 11, at + n) })
    else if (tag === GONE) told.gone.push(placed(at))
    else if (tag === DUST) told.dust.push({ at: [f[at], f[at + 1], f[at + 2]], kind: words[at + 3], amount: words[at + 4] })
    else if (tag === BROKE) told.broke.push(words[at])
    else if (tag === FIRE) told.fire = f.slice(at + 1, at + n)
    else if (tag === FLOW) told.water = words.slice(at, at + n)
    else if (tag === BURST) told.bursts.push({ at: [f[at], f[at + 1], f[at + 2]], radius: words[at + 3] })
    else if (tag === STRUCK) told.struck.push({ a: words[at], b: words[at + 1], at: [f[at + 2], f[at + 3], f[at + 4]], speed: f[at + 5], push: f[at + 6], kindA: words[at + 7], kindB: words[at + 8], flags: words[at + 9], took: n === STRUCK_SHORT ? [f[at + 5], f[at + 5]] : [f[at + 10], f[at + 11]], way: n === STRUCK_SHORT ? [0, 0, 0] : [f[at + 12], f[at + 13], f[at + 14]] })
    else if (tag === LIVE) for (let k = at; k < at + n; k += 12) {
      // Flag 64 reuses vehicle frame words for speed and the road pulse. Keep the steering tuple
      // and the full quaternion of walkers and older senders intact.
      const flags = words[k + 7], rolling = (flags & 64) !== 0
      told.live.push({
        id: words[k], speed: f[k + 1], horizontalSpeed: rolling ? f[k + 9] : undefined, roadPulse: rolling ? f[k + 10] : 0,
        feet: words[k + 2], touches: words[k + 3], go: f[k + 4], turn: f[k + 5], rise: f[k + 6],
        aloft: (flags & 1) !== 0, boosting: (flags & 2) !== 0, launching: (flags & 4) !== 0,
        needsRepair: (flags & 8) !== 0, wrecked: (flags & 32) !== 0, boost: ((flags >>> 8) & 255) / 255,
        burnout: ((flags >>> 16) & 255) / 255, detachedWheels: (flags >>> 24) & 15, wear: ((flags >>> 28) & 15) / 15,
        frame: [f[k + 8], rolling ? 0 : f[k + 9], rolling ? 0 : f[k + 10], f[k + 11]],
      })
    }
    else if (tag === WHEELS) for (let k = at; k < at + n; k += 14) told.wheels.push({ id: words[k], words: words.subarray(k, k + 14) })
    else if (tag === SCRAPE) for (let k = at; k < at + n; k += 7) told.scrapes.push({ id: words[k], at: [f[k + 1], f[k + 2], f[k + 3]], slid: f[k + 4], drag: f[k + 5], kind: words[k + 6] })
    else if (tag === PLOUGH) told.ploughed.push(i32.subarray(at, at + n))
    else if (tag === FELLED) told.felled.push({ id: words[at], what: words[at + 1], at: [i32[at + 2], i32[at + 3], i32[at + 4]], toward: [f[at + 5], f[at + 6]], how: words[at + 7] })
    else if (tag === FIGURE) told.figures.push({ id: words[at], size: [words[at + 1], words[at + 2], words[at + 3]], com: [f[at + 4], f[at + 5], f[at + 6]] })
    else if (tag === MOVES || tag === DRAWN) {
      // The mover's places for the picture (`Answer.drawMoves`) come with what an f32 left out of x and z.
      const fine = tag === DRAWN
      for (let k = at; k < at + n; k += fine ? 10 : 8) {
        let entry = movePool[moveCount]
        if (!entry) movePool[moveCount] = entry = { id: 0, pos: [0, 0, 0], rot: [0, 0, 0, 1] }
        entry.id = words[k]
        entry.pos[0] = f[k + 1] + (fine ? f[k + 8] : 0); entry.pos[1] = f[k + 2]; entry.pos[2] = f[k + 3] + (fine ? f[k + 9] : 0)
        entry.rot[0] = f[k + 4]; entry.rot[1] = f[k + 5]; entry.rot[2] = f[k + 6]; entry.rot[3] = f[k + 7]
        told.moves[moveCount++] = entry
      }
    }
    else if (tag === POSE) for (let k = at; k < at + n; k += POSE_RECORD_WORDS) told.poses.push(unpackPoseWords(words, k))
    else if (tag === SKIN_CLIP) {
      told.skinClips.push({
        childId: words[at],
        parentId: words[at + 1],
        off: [i32[at + 2], i32[at + 3], i32[at + 4]],
        size: [words[at + 5], words[at + 6], words[at + 7]],
        cutKind: words[at + 8],
        params: [f[at + 9], f[at + 10], f[at + 11], f[at + 12], f[at + 13], f[at + 14], f[at + 15], f[at + 16]],
        mask: words.slice(at + 17, at + n),
      })
    }
    i = at + n
  }
  told.moves.length = moveCount
  told.serialSkips = pendingSerialSkips
  return told
}

export function read(words: Uint32Array<ArrayBuffer>): Told {
  return readInto(words, createToldScratch())
}

export const AHEAD_MOST = 0.1
export const AHEAD_SPEED = 2000
export const AHEAD_K_MOST = 2
export const AHEAD_MIN_TOOK = 4e-3

/**
 * Extrapolates a body's pose from `from` -> `to` by `elapsedSec` (clamped by `AHEAD_MOST` and `AHEAD_K_MOST`,
 * skipping sub-`AHEAD_MIN_TOOK` steps and teleports faster than `AHEAD_SPEED`) into `outPos`/`outRot` in place (#330).
 * Returns `true` when `outPos`/`outRot` were written.
 */
export function extrapolatePose(
  fromPos: readonly [number, number, number],
  fromRot: readonly [number, number, number, number],
  toPos: readonly [number, number, number],
  toRot: readonly [number, number, number, number],
  elapsedSec: number,
  tookSec: number,
  outPos: [number, number, number],
  outRot: [number, number, number, number],
): boolean {
  if (tookSec < AHEAD_MIN_TOOK) return false
  const dx = toPos[0] - fromPos[0], dy = toPos[1] - fromPos[1], dz = toPos[2] - fromPos[2]
  if (Math.hypot(dx, dy, dz) > AHEAD_SPEED * tookSec) return false
  const k = Math.min(AHEAD_K_MOST, Math.min(AHEAD_MOST, Math.max(0, elapsedSec)) / tookSec)
  const near = fromRot[0] * toRot[0] + fromRot[1] * toRot[1] + fromRot[2] * toRot[2] + fromRot[3] * toRot[3] < 0 ? -1 : 1
  const q0 = toRot[0] + (toRot[0] - near * fromRot[0]) * k
  const q1 = toRot[1] + (toRot[1] - near * fromRot[1]) * k
  const q2 = toRot[2] + (toRot[2] - near * fromRot[2]) * k
  const q3 = toRot[3] + (toRot[3] - near * fromRot[3]) * k
  const invLen = 1 / (Math.hypot(q0, q1, q2, q3) || 1)
  outPos[0] = toPos[0] + dx * k
  outPos[1] = toPos[1] + dy * k
  outPos[2] = toPos[2] + dz * k
  outRot[0] = q0 * invLen
  outRot[1] = q1 * invLen
  outRot[2] = q2 * invLen
  outRot[3] = q3 * invLen
  return true
}
