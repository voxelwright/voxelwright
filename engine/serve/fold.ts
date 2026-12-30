// A world's file made short (#2447): all that was done to its cells, as the last word on each.
//
// A page that joins is told all that a world has kept, and most of what is done to cells is done one at a time (a fire)
// or again and again (rubble). One evening's grass fire was 122 MB, and nobody could join after it. Folded, the same
// cells are 18 MB, and 4 MB as they are sent (`PACKED`). What a cell is at the end does not change by a bit.
//
// What must stay in order does: a blast is done again to whatever stands there, and a made thing's cells are its own.
// Before each of those, what was done to the cells it may reach is said, and all else goes on waiting for its last word.
//
// What is said of bodies that are no more, and what was seen once (dust), is left out: a world started again has none of it.
//
// Where the world mends itself (mended.ts), what was mended by then goes out of it in the same go, and cells that were
// put back are cells like any other.
//
// It is seconds of work, so it is done on a thread of its own (`folded`), by the core (core/src/fold.rs).

import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { deflateRawSync } from 'node:zlib'
import { blocksOf, reach, worldRows } from '../anchor-zones.mjs'
import type { CoreExports } from '../page/core-abi.d.ts'
import type { Ask, Box, Frame } from './asks.ts'
import type { Mended } from './mended.ts'
import { ECHO, LOG, PACKED_MOST, boxRound, frame, words, type Block, type Row } from './protocol.ts'
import { partOf, takePlace, writeAll } from './world-file.ts'

/** Records of the core's (bodies/mod.rs) that write cells: rows, which are folded, and boxes, which stay as they are (of a house that came down, and cut out of a walk-in's stock). */
const EDIT = 1, BOXES = new Set([15, 17])
/** Said of a body, by its number: worth something while it is about. */
const BORN = 2, GONE = 3, BROKE = 6, FIGURE = 12, SKIN_CLIP = 16
export const OF_BODY = new Set([BORN, GONE, BROKE, FIGURE, SKIN_CLIP])
/** Seen once, by whoever was there: dust, sparks, a ghost struck, cells driven through, a mark for the one core. */
export const SEEN = new Set([4, 9, 13, 19, 20])
/** A frame of folded rows is about this big at the most: a page works through one at a time. */
const FRAME = 1 << 20
const ALL = [-(2 ** 31), -(2 ** 31), -(2 ** 31), 2 ** 31 - 1, 2 ** 31 - 1, 2 ** 31 - 1]
/** A world this small is not worth folding; and how long apart, ms. */
export const FOLD_LEAST = 2 << 20, FOLD_APART = 10_000
/** How big a world's file is to be before it is folded again: grown by half, but by no less than is worth it and no more than a page would wait for. */
export const foldNext = (bytes: number) => bytes + Math.min(Math.max(bytes / 2, FOLD_LEAST), 32 << 20)

/** The words of a box, one by one, as the core takes them. */
type Six = [x0: number, y0: number, z0: number, x1: number, y1: number, z1: number]
/** Whether a frame, by its place in the log, belongs to something that will be taken out of the log whole. */
export type Own = (i: number) => boolean
/** Whether what a frame says of a body, by its number, is still worth telling. */
export type Still = (at: number, id: number) => boolean

const ball = (x: number, y: number, z: number, radius: number, kind: number): Box => { const r = reach(radius, kind); return [x - r, y - r, z - r, x + r + 1, y + r + 1, z + r + 1] }
/** The boxes of cells an ask that is kept may change. */
function boxesOf(ask: Ask): Box[] {
  if (ask.blast) return [ball(...ask.blast, ask.radius!, 0)]
  if (!ask.edit) return []
  return ([...blocksOf(ask.edit)] as Block[]).flatMap((b) => (b.ball ? [ball(...b.ball)] : b.runs.length ? [boxRound(worldRows(b.runs, b.per) as Row[])] : []))
}

/** Where each record of a frame's words begins and ends. */
const recordsOf = (w: Int32Array) => { const out: [from: number, end: number][] = []; for (let i = 0; i < w.length; i += 2 + w[i + 1]) out.push([i, i + 2 + w[i + 1]]); return out }
const wordsOf = (f: Frame) => new Int32Array(f.buffer.slice(f.byteOffset + 28, f.byteOffset + f.length))

/**
 * Which records of bodies are still worth telling, once all of a log is done: `(which frame, body)`. Those of a body
 * that is about at the end, since it was born; of all it was cut from, whose look it has, though they be no more (a car
 * is said to have broken before its wreck is born of it); and of any that a frame which stays whole speaks of. A piece
 * that fell and lay down is cells by then, and those are rows. In pieces, for a log is long: what makes the file shorter by
 * what has been mended (mended.ts) goes by this too, and has only the server's own thread.
 */
export function* abouts(log: readonly Frame[], own: Own = () => false): Generator<void, Still> {
  /** Where a body's last life began, whether it is over or not; who is about; what each was cut from, and where that one's life began. */
  const born = new Map<number, number>(), here = new Set<number>(), from = new Map<number, Map<number, number>>(), whole = new Set<number>()
  for (let at = 0; at < log.length; at++) {
    const f = log[at]
    if (at % 64 === 63) yield
    if (f.readUInt32LE(0) !== LOG) continue
    for (let k = 28; k < f.length; k += 8 + f.readUInt32LE(k + 4) * 4) {
      const tag = f.readUInt32LE(k)
      if (!OF_BODY.has(tag)) continue
      const id = f.readUInt32LE(k + 8)
      if (own(at)) whole.add(id)
      if (tag === BORN || tag === FIGURE) { if (!here.has(id)) { here.add(id); born.set(id, at); from.delete(id) } }
      else if (tag === SKIN_CLIP) { const of = f.readUInt32LE(k + 12), cuts = from.get(id) ?? from.set(id, new Map()).get(id)!; cuts.set(of, Math.min(cuts.get(of) ?? Infinity, born.get(of) ?? at)) }
      else here.delete(id)
    }
  }
  const since = new Map<number, number>([...here].map((id) => [id, born.get(id)!])), next = [...here]
  for (let id; (id = next.pop()) !== undefined;) for (const [of, at] of from.get(id) ?? []) if (!(since.get(of)! <= at)) { since.set(of, at); next.push(of) }
  return (at, id) => whole.has(id) || at >= (since.get(id) ?? Infinity)
}
const about = (log: readonly Frame[], own: Own): Still => { const work = abouts(log, own); for (;;) { const { done, value } = work.next(); if (done) return value } }

/** What a fold asks of the core. */
export type FoldCore = Pick<CoreExports, 'memory' | 'edits_room' | 'fold_put' | 'fold_take' | 'fold_words'>
/** A frame of a folded log: `was`, which of the log it is, or -1. */
export interface Folded { was: number; frame: Frame }

/**
 * The frames of a world's log, folded: each {was, frame}, where `was` is which frame of the log it is, untouched, or
 * -1 for one that is made here. `own(i)`: whether a frame belongs to something that will be taken out of the log whole.
 * `heals`: cells that mending put back (put-back.mjs) are folded too, and else they stay an ask as they were.
 */
export function fold(core: FoldCore, log: readonly Frame[], own: Own = () => false, heals = false): Folded[] {
  const out: Folded[] = [], still = about(log, own)
  const put = (rows: ArrayLike<number>) => { const at = core.edits_room(rows.length); new Int32Array(core.memory.buffer, at, rows.length).set(rows); core.fold_put(rows.length) }
  const flush = (box: Box | Int32Array) => {
    const n = core.fold_take(...(box as Six))
    if (!n) return
    const all = new Uint32Array(core.memory.buffer, core.fold_words(), n).slice()
    for (let from = 0, at = 0; at < n;) {
      at += 2 + all[at + 1]
      if (at < n && (at + 2 + all[at + 1] - from) * 4 <= FRAME) continue
      out.push({ was: -1, frame: frame(LOG, 0, words([0, 0, 0, 0], all.subarray(from, at))) })
      from = at
    }
  }
  log.forEach((f, was) => {
    if (f.readUInt32LE(0) === ECHO) {
      const ask: Ask = JSON.parse(f.subarray(12).toString('utf8'))
      if (heals && ask.heal === 'ground') return put(ask.edit!.slice(2))
      for (const box of boxesOf(ask)) flush(box)
      out.push({ was, frame: f })
      return
    }
    const w = wordsOf(f), records = recordsOf(w), left = own(was) ? records : records.filter(([i]) => !SEEN.has(w[i]) && (!OF_BODY.has(w[i]) || still(was, w[i + 2])))
    if (own(was) || (left.length === records.length && !left.some(([i]) => w[i] === EDIT))) {
      for (const [i] of left) if (w[i] === EDIT || BOXES.has(w[i])) flush(w.subarray(i + 2, i + 8))
      out.push({ was, frame: f })
      return
    }
    // Its rows are held; what else it says stays where it was said.
    let rest: Buffer[] = []
    const settle = () => { if (rest.length) out.push({ was: -1, frame: frame(LOG, 0, Buffer.concat([f.subarray(12, 28), ...rest])) }); rest = [] }
    for (const [i, end] of left) {
      if (w[i] === EDIT) { put(w.subarray(i + 8, end)); continue }
      if (BOXES.has(w[i])) { settle(); flush(w.subarray(i + 2, i + 8)) }
      rest.push(f.subarray(28 + i * 4, 28 + end * 4))
    }
    settle()
  })
  flush(ALL)
  return out
}

/** What a PACKED frame carries for a LOG frame: how long that frame's words are, and the words, deflated. */
export const pack = (f: Frame) => { const size = Buffer.alloc(4); size.writeUInt32LE(f.length - 12); return Buffer.concat([size, deflateRawSync(f.subarray(12), { level: 6 })]) }

const framesOf = (all: Buffer) => { const out: Frame[] = []; for (let at = 0; at + 12 <= all.length;) { const end = at + 12 + all.readUInt32LE(at + 8); if (end > all.length) break; out.push(all.subarray(at, end)); at = end } return out }

/** What a world's file is written to while it is made shorter by what has been mended (mended.ts). */
export const shorterOf = (file: string) => `${file}.shorter`
/** The files that were being written to take the place of a world's when its server was stopped: no use to anyone. */
export function sweep(file: string) {
  for (const name of readdirSync(dirname(file))) if (name.startsWith(`${basename(file)}.fold-`)) rmSync(join(dirname(file), name), { force: true })
  for (const f of [shorterOf(file), partOf(file)]) rmSync(f, { force: true })
}

/** What a fold is made of. */
export interface FoldAsk {
  /** The core's program. */ core: Uint8Array<ArrayBuffer>
  /** The world's file, and how much of it is folded: so many bytes, which are so many frames. */ file: string; bytes: number; count: number
  /** The places in the log of the frames that will go whole. */ own: number[]
  /** What was mended and is still in the file. */ mended?: Mended[] | null
}
/** A fold that is done: `was` says of each frame which of the old it is, or -1; `packs`, what is sent for one made here, or null. */
export interface FoldMade { into: string; size: number; frames: Frame[]; was: number[]; packs: (Buffer | null)[] }
/** What the fold's thread says when it is done: the bytes of the file, and the rest as `FoldMade` has it. */
interface FoldSaid { all: ArrayBuffer; was: number[]; packs: (Uint8Array<ArrayBuffer> | null)[] }

/**
 * Folds the first `bytes` of a world's file, which are `count` frames, on a thread of its own, into a file no other
 * fold writes to. `own`: which of its frames belong to something that will go whole. `mended`, where the world mends itself:
 * what was mended and is still in it (mended.ts `lend`), which goes. `done` is null if it was let go
 * (`stop`), and else {into, size: that file; frames: the new ones, numbered; was: which of the old each is, or -1;
 * packs: what is sent for the ones made here}.
 */
export function folded({ core, file, bytes, count, own, mended = null }: FoldAsk): { done: Promise<FoldMade | null>; into: string; stop: () => Promise<number> } {
  const into = `${file}.fold-${randomUUID()}`, thread = new Worker(new URL(import.meta.url), { workerData: { folds: { core, file, bytes, count, own, mended, into } } })
  const done = new Promise<FoldMade | null>((resolve, reject) => {
    thread.on('message', ({ all, was, packs }: FoldSaid) => resolve({ into, size: all.byteLength, frames: framesOf(Buffer.from(all)), was, packs: packs.map((p) => p && Buffer.from(p.buffer)) }))
    thread.on('error', reject)
    thread.on('exit', () => resolve(null))
  })
  return { done, into, stop: () => thread.terminate() }
}

/** Puts a folded file in the place of the world's, with what was done meanwhile behind it. One that is not all there never takes that place: then this throws, and the world's is as it was. */
export const install = ({ into, size }: Pick<FoldMade, 'into' | 'size'>, tail: Uint8Array, file: string) => takePlace(into, file, tail, size)

/** What the fold's thread does. */
async function work({ core, file, bytes, count, own, mended, into }: FoldAsk & { into: string }) {
  const { instance } = await WebAssembly.instantiate(core, {}), owned = new Set(own)
  const read = Buffer.alloc(bytes), was = openSync(file, 'r')
  try { for (let at = 0, n: number; at < bytes && (n = readSync(was, read, at, bytes - at, at)); at += n); } finally { closeSync(was) }
  let log = framesOf(read), from = log.map((_, i) => i)
  if (log.length !== count || log.reduce((n, f) => n + f.length, 0) !== bytes) throw new Error(`the file is not what the world has done: ${log.length} frames of ${count}`)
  if (mended?.length) {
    const { shorter } = await import('./mended.ts'), cuts = shorter(log, mended, undefined, (i) => owned.has(i))
    let step
    do step = cuts.next(); while (!step.done)
    from = from.filter((i) => step.value[i])
    log = step.value.filter(Boolean) as Frame[]
  }
  const made = fold(instance.exports as FoldCore, log, (i) => owned.has(from[i]), !!mended), all = Buffer.from(new ArrayBuffer(made.reduce((n, { frame: f }) => n + f.length, 0)))
  let at = 0
  made.forEach(({ frame: f }, n) => { all.set(f, at); all.writeUInt32LE(n, at + 4); at += f.length })
  const packs = made.map((m) => (m.was < 0 && m.frame.length > 4096 && m.frame.length <= PACKED_MOST ? Uint8Array.from(pack(m.frame)) : null))
  const to = openSync(into, 'wx')
  try { writeAll(to, all, 0); fsyncSync(to) } finally { closeSync(to) }
  // (Given over, not copied: they are as big as the world is.)
  parentPort!.postMessage({ all: all.buffer, was: made.map((m) => (m.was < 0 ? -1 : from[m.was])), packs }, [all.buffer, ...packs.flatMap((p) => (p ? [p.buffer] : []))])
}
if (!isMainThread && workerData?.folds) work(workerData.folds)
