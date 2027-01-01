#!/usr/bin/env node
// Makes the player's motion set, engine/sf/characters/player.mot, from the takes named in sources.json.
//
//   node engine/sf/motion/build-motion.ts [--kept <folder of raw takes>] [--out <file>]
//
// The raw takes (numpy archives of the generator, named by `raw`) are not in the repository. Each entry of sources.json
// says how its take was made and what to cut from it: `rate` plays it faster or slower (one number, or points of the
// source's speed and the rate there), `rest` stands that many frames first, `from` and `to` are frames after that, `loop` closes the cut on itself, `mirror` names the same take made for the other side.
// `stands` names a shoe and the first and last frame of the cut it is to stand on the road, where neither the generator nor `plant` (fit.ts) has it
// standing. It is a correction of the recording: a shoe that is down but turns or skids there was lifted 3 cm and carried along, and is planted instead.
// The file's layout is described in kits/characters/motion-set.ts, which reads it.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync } from 'node:zlib'
import { FPS, fit, fitter, mirror, readTake, warp } from './fit.ts'
import { aboutY, act, add, fromQuat, mul, slerp, sub, toQuat } from './rig.ts'
import type { FittedFrame, Rate, TakeFrame } from './fit.ts'
import type { Rot, Vec } from './rig.ts'

/** What this file reads of an entry of sources.json. The head of this file says what each does. */
export interface SourceTake {
  name: string
  tags: string[]
  raw: string
  rawSha256: string
  rate: Rate
  rest?: number
  from: number
  to: number
  loop?: boolean
  mirror?: string
  stands?: ['left' | 'right', number, number][]
}
/** Frames that start at the origin, and for a loop where the root stands at the frame after the last. */
interface HomeTake { frames: FittedFrame[]; next?: Vec }
/** A take as the file has it (kits/characters/motion-set.ts `MotionTake`), before it is packed. */
export interface MadeTake extends HomeTake { name: string; tags: string[]; mirrored: boolean }
/** A turn about the vertical, then a move on the ground. */
interface Step { R: Rot; t: Vec }

const facing = (f: TakeFrame) => { const l = f.rot[0]; return Math.atan2(l[2], l[8]) }
/** The step on the ground that takes frame `a` to where frame `b` stands and faces. */
const move = (a: TakeFrame, b: TakeFrame): Step => { const R = aboutY(facing(b) - facing(a)), t = sub(b.hip, act(R, a.hip)); return { R, t: [t[0], 0, t[2]] } }
const moved = (f: TakeFrame, { R, t }: Step): TakeFrame => ({ rot: f.rot.map(r => mul(R, r)), hip: add(act(R, f.hip), t), down: f.down })
const back = ({ R, t }: Step): Step => { const Q = [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]], v = act(Q, t); return { R: Q, t: [-v[0], 0, -v[2]] } }

/** Fits frames `from` up to `to` so that `to` is `from` again, further along: the last frames ease into the first stride. */
export function fitLoop(take: TakeFrame[], from: number, to: number, ease = 10) {
  if (from < ease || to >= take.length) throw new Error(`a loop from ${from} to ${to} needs ${ease} frames before it`)
  const D = move(take[from], take[to]), cut = take.slice(from, to), n = cut.length
  for (let i = 1; i <= ease; i++) {
    const at = n - ease + i
    if (at >= n) break
    const u = i / ease, w = u * u * (3 - 2 * u), a = cut[at], b = moved(take[from - ease + i], D)
    cut[at] = { rot: a.rot.map((r, j) => fromQuat(slerp(toQuat(r), toQuat(b.rot[j]), w))), hip: a.hip.map((v, k) => v + (b.hip[k] - v) * w), down: w < 0.5 ? a.down : b.down }
  }
  // Fit it with its own neighbours on both sides, so the seam is planted like any other step.
  const pad = Math.min(24, n), long = [...cut.slice(n - pad).map(f => moved(f, back(D))), ...cut, ...cut.slice(0, pad).map(f => moved(f, D))]
  const all = fit(long), out = all.slice(pad, pad + n)
  return { frames: out, next: all[pad + n].root }
}

/** Every take starts at the origin with heading 0. */
function home(frames: FittedFrame[], next?: Vec): HomeTake {
  const [x, z, h] = frames[0].root, R = aboutY(-h), to = (r: Vec) => { const p = act(R, [r[0] - x, 0, r[1] - z]); return [p[0], p[2], r[2] - h] }
  return { frames: frames.map((f) => ({ ...f, root: to(f.root) })), next: next && to(next) }
}

export function makeTake(entry: SourceTake, folder: string, flip = false) {
  const file = join(folder, entry.raw + '.npz')
  if (!existsSync(file)) throw new Error(`${entry.name}: no raw take at ${file}`)
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (hash !== entry.rawSha256) throw new Error(`${entry.name}: ${entry.raw}.npz is not the take sources.json describes (${hash})`)
  let take = warp(readTake(file), entry.rate, entry.rest)
  for (const [side, a, b] of entry.stands ?? []) for (let f = entry.from + a; f <= entry.from + b; f++) take[f] = { ...take[f], down: take[f].down.map((v, i) => i === (side === 'left' ? 1 : 3) ? 1 : v) }
  if (flip) take = mirror(take)
  if (entry.loop) { const l = fitLoop(take, entry.from, entry.to); return home(l.frames, l.next) }
  return home(fit(take).slice(entry.from, entry.to))
}

const swap = (t: string) => t === 'left' ? 'right' : t === 'right' ? 'left' : t

export function encode(takes: MadeTake[], joints: readonly string[]) {
  const n = takes.reduce((a, t) => a + t.frames.length, 0), j = joints.length, table = []
  const root = new Float32Array(n * 3), hips = new Float32Array(n * 3), turns = new Uint16Array(n * j * 3), contacts = new Uint8Array(n)
  let at = 0
  for (const t of takes) {
    table.push({ name: t.name, first: at, count: t.frames.length, tags: t.tags, loop: !!t.next, ...(t.next && { wrap: [t.next[0] * 10, t.next[1] * 10, t.next[2]].map(v => +v.toFixed(5)) }), mirrored: t.mirrored })
    for (const f of t.frames) {
      // Metres to world cells; steps finer than anybody sees are rounded off so the file packs well.
      root.set([Math.fround(Math.round(f.root[0] * 1e5) / 1e4), Math.round(f.root[1] * 1e5) / 1e4, Math.round(f.root[2] * 1e5) / 1e5], at * 3)
      hips.set(f.hip.map((v) => Math.round(v * 1e5) / 1e4), at * 3)
      contacts[at] = f.contacts.reduce((a, c, i) => a | (c ? 1 << i : 0), 0)
      f.local.forEach((q, k) => {
        let m = 0
        for (let i = 1; i < 4; i++) if (Math.abs(q[i]) > Math.abs(q[m])) m = i
        const s = q[m] < 0 ? -1 : 1, w = [0, 1, 2, 3].filter(i => i !== m).map(i => Math.max(0, Math.min(32767, Math.round((q[i] * s * Math.SQRT2 + 1) * 16383.5))))
        turns.set([w[0] | (m & 1) << 15, w[1] | (m >> 1) << 15, w[2]], (k * n + at) * 3)
      })
      at++
    }
  }
  const json = Buffer.from(JSON.stringify({ fps: FPS, frames: n, joints, takes: table })), start = (8 + json.length + 3) & ~3, head = Buffer.alloc(start)
  head.write('MOT1', 0, 'latin1'); head.writeUInt32LE(json.length, 4); json.copy(head, 8)
  return Buffer.concat([head, ...[root, hips, turns, contacts].map(a => Buffer.from(a.buffer, a.byteOffset, a.byteLength))])
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = (n: string, d: string) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1] }
  const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
  const folder = option('--kept', join(homedir(), '.village/engine/motion-2498/kept')), out = option('--out', here('../characters/player.mot'))
  // Kept by hand beside this file.
  const sources: { takes: SourceTake[] } = JSON.parse(readFileSync(here('sources.json'), 'utf8')), takes: MadeTake[] = []
  for (const e of sources.takes) {
    takes.push({ name: e.name, tags: e.tags, mirrored: false, ...makeTake(e, folder) })
    if (e.mirror) takes.push({ name: e.mirror, tags: e.tags.map(swap), mirrored: true, ...makeTake(e, folder, true) })
  }
  const file = encode(takes, fitter().rig.names)
  writeFileSync(out, file)
  const n = takes.reduce((a, t) => a + t.frames.length, 0)
  console.log(`${out}: ${takes.length} takes, ${(n / FPS).toFixed(1)} s (${(takes.filter(t => !t.mirrored).reduce((a, t) => a + t.frames.length, 0) / FPS).toFixed(1)} s before mirroring), ${(file.length / 1e6).toFixed(2)} MB, ${(brotliCompressSync(file).length / 1e6).toFixed(2)} MB after brotli`)
}
