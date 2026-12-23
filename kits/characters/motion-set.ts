/**
 * Reads the player's motion set (`engine/sf/characters/player.mot`, written by `engine/sf/motion/build-motion.mjs`): takes at
 * 30 frames a second on the Style C skeleton, for a controller that searches them. It only reads: no blending, no search.
 *
 * Units and axes are the character pack's: world cells (10 cm), Y up, facing -Z at heading 0. A heading of `h` faces
 * `(-sin h, -cos h)` on the ground, so a positive heading is a turn to the left. Every take starts at the origin, facing -Z.
 *
 * File, little endian: `MOT1`, u32 length of the JSON table, the table, zeros up to 4 bytes, then for `n` frames and `j` joints
 *   f32 root[n][3]      x, z and heading of the body on the ground
 *   f32 hips[n][3]      the hip joint in the root's frame: right, up from the ground, back
 *   u16 turns[j][n][3]  local rotations, smallest three: see `rotationInto`
 *   u8  contacts[n]     which part of which shoe carries: see `Contact`
 */

export const MOT_MAGIC = 'MOT1'

/** Bits of `contacts`. */
export const Contact = { leftHeel: 1, leftBall: 2, rightHeel: 4, rightBall: 8 } as const

export interface MotionTake {
  readonly name: string
  /** First frame in the arrays, and how many. */
  readonly first: number
  readonly count: number
  /** What it is: a gait (`walk`, `jog`, `sprint`, `idle`), a kind (`steady`, `start`, `stop`, `arc`, `turn` ...) and a side. */
  readonly tags: readonly string[]
  /** The first frame follows the last. `wrap` is then where the root stands at that next frame, from the take's first. */
  readonly loop: boolean
  readonly wrap?: readonly [x: number, z: number, heading: number]
  /** Made from the take of the other side. */
  readonly mirrored: boolean
}

export interface MotionSet {
  readonly fps: number
  readonly frames: number
  /** Joint names in the order of the pack's `jointNodes`. */
  readonly joints: readonly string[]
  readonly takes: readonly MotionTake[]
  readonly root: Float32Array<ArrayBuffer>
  readonly hips: Float32Array<ArrayBuffer>
  readonly turns: Uint16Array<ArrayBuffer>
  readonly contacts: Uint8Array<ArrayBuffer>
}

const whole = (v: unknown, least: number, most: number): boolean => Number.isInteger(v) && (v as number) >= least && (v as number) <= most
/** A table that asks for frames the file has not got, or for no end of them, is refused before anything is made of it. */
function check({ fps, frames, joints, takes }: Pick<MotionSet, 'fps' | 'frames' | 'joints' | 'takes'>): void {
  if (!Number.isFinite(fps) || fps < 1 || fps > 240 || !whole(frames, 1, 1 << 24) || !Array.isArray(joints) || !whole(joints.length, 1, 256) || !Array.isArray(takes) || !takes.length) throw new Error('motion set: its table is not one')
  let all = 0
  for (const t of takes) {
    if (!t || typeof t.name !== 'string' || !Array.isArray(t.tags)) throw new Error('motion set: a take with no name or tags')
    if (!whole(t.count, 2, frames) || !whole(t.first, 0, frames - t.count)) throw new Error(`motion set: "${t.name}" is not in its ${frames} frames`)
    if (t.loop && !(Array.isArray(t.wrap) && t.wrap.length === 3 && t.wrap.every(Number.isFinite))) throw new Error(`motion set: "${t.name}" goes round to nowhere`)
    all += t.count
  }
  // (Each take has its own frames.)
  if (all > frames) throw new Error(`motion set: its takes ask for ${all} frames of ${frames}`)
}

export function parseMotionSet(buffer: ArrayBuffer): MotionSet {
  const head = new DataView(buffer)
  let magic = ''
  for (let i = 0; i < 4 && i < buffer.byteLength; i++) magic += String.fromCharCode(head.getUint8(i))
  if (magic !== MOT_MAGIC) throw new Error(`not a motion set: starts with "${magic}"`)
  if (buffer.byteLength < 8) throw new Error('motion set too short')
  const size = head.getUint32(4, true)
  if (8 + size > buffer.byteLength) throw new Error(`motion set's table is ${size} bytes, in a file of ${buffer.byteLength}`)
  const table = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, size))) as Pick<MotionSet, 'fps' | 'frames' | 'joints' | 'takes'>
  check(table)
  const n = table.frames, j = table.joints.length, at = (8 + size + 3) & ~3
  const want = at + n * 24 + n * j * 6 + n
  if (buffer.byteLength !== want) throw new Error(`motion set is ${buffer.byteLength} bytes, its table asks for ${want}`)
  return {
    ...table,
    root: new Float32Array(buffer, at, n * 3),
    hips: new Float32Array(buffer, at + n * 12, n * 3),
    turns: new Uint16Array(buffer, at + n * 24, n * j * 3),
    contacts: new Uint8Array(buffer, at + n * 24 + n * j * 6, n),
  }
}

/**
 * Writes the local rotation (x, y, z, w) of `joint` at `frame` into `out` from `at`: what the pack's node of that joint
 * takes as its rotation. The largest part is left out of the file; the top bits of the first two words say which it was.
 */
export function rotationInto(set: MotionSet, frame: number, joint: number, out: Float32Array | number[], at = 0): void {
  const o = (joint * set.frames + frame) * 3, a = set.turns[o], b = set.turns[o + 1], c = set.turns[o + 2]
  const largest = (a >> 15) | ((b >> 15) << 1)
  let left = 1
  for (let k = 0, i = 0; k < 4; k++) {
    if (k === largest) continue
    const v = (((i === 0 ? a : i === 1 ? b : c) & 32767) / 16383.5 - 1) * Math.SQRT1_2
    out[at + k] = v
    left -= v * v
    i++
  }
  out[at + largest] = Math.sqrt(Math.max(0, left))
}
