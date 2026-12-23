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
// It is seconds of work, so it is done on a thread of its own (`folded`), by the core (core/src/fold.rs).

import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { deflateRawSync } from 'node:zlib'
import { blocksOf, reach, worldRows } from '../anchor-zones.mjs'
import { ECHO, LOG, PACKED_MOST, boxRound, frame, words } from './protocol.mjs'

/** Records of the core's (bodies/mod.rs) that write cells: rows, which are folded, and boxes, which stay as they are. */
const EDIT = 1, EDIT_BOXES = 15
/** Said of a body, by its number: worth something while it is about. */
const BORN = 2, GONE = 3, BROKE = 6, FIGURE = 12, SKIN_CLIP = 16, OF_BODY = new Set([BORN, GONE, BROKE, FIGURE, SKIN_CLIP])
/** Seen once, by whoever was there: dust, sparks, a ghost struck, cells driven through, a mark for the one core. */
const SEEN = new Set([4, 9, 13, 19, 20])
/** A frame of folded rows is about this big at the most: a page works through one at a time. */
const FRAME = 1 << 20
const ALL = [-(2 ** 31), -(2 ** 31), -(2 ** 31), 2 ** 31 - 1, 2 ** 31 - 1, 2 ** 31 - 1]
/** A world this small is not worth folding, and one that was is folded again when it has grown by half and by this much; and how long apart, ms. */
export const FOLD_LEAST = 2 << 20, FOLD_APART = 10_000

const ball = (x, y, z, radius, kind) => { const r = reach(radius, kind); return [x - r, y - r, z - r, x + r + 1, y + r + 1, z + r + 1] }
/** The boxes of cells an ask that is kept may change. */
function boxesOf(ask) {
  if (ask.blast) return [ball(...ask.blast, ask.radius, 0)]
  if (!ask.edit) return []
  return [...blocksOf(ask.edit)].flatMap((b) => (b.ball ? [ball(...b.ball)] : b.runs.length ? [boxRound(worldRows(b.runs, b.per))] : []))
}

const recordsOf = (w) => { const out = []; for (let i = 0; i < w.length; i += 2 + w[i + 1]) out.push([i, i + 2 + w[i + 1]]); return out }
const wordsOf = (f) => new Int32Array(f.buffer.slice(f.byteOffset + 28, f.byteOffset + f.length))

/**
 * Which records of bodies are still worth telling, once all of a log is done: `(which frame, body)`. Those of a body
 * that is about at the end, since it was born; of one it was cut from, whose look it has; and of any that a frame
 * which stays whole speaks of. A piece that fell and lay down is cells by then, and those are rows.
 */
function about(log, own) {
  const born = new Map(), parents = new Map(), whole = new Set()
  log.forEach((f, at) => {
    if (f.readUInt32LE(0) !== LOG) return
    const w = wordsOf(f)
    for (const [i] of recordsOf(w)) {
      const tag = w[i], id = w[i + 2]
      if (!OF_BODY.has(tag)) continue
      if (own(at)) whole.add(id)
      if (tag === BORN || tag === FIGURE) { if (!born.has(id)) born.set(id, at) }
      else if (tag === SKIN_CLIP) parents.set(id, [w[i + 3], born.get(w[i + 3]) ?? at])
      else born.delete(id)
    }
  })
  for (const id of [...born.keys()]) for (let up = parents.get(id), n = 0; up && n < 32; up = parents.get(up[0]), n++) born.set(up[0], Math.min(born.get(up[0]) ?? Infinity, up[1]))
  return (at, id) => whole.has(id) || at >= (born.get(id) ?? Infinity)
}

/**
 * The frames of a world's log, folded: each {was, frame}, where `was` is which frame of the log it is, untouched, or
 * -1 for one that is made here. `own(i)`: whether a frame belongs to something that will be taken out of the log whole.
 */
export function fold(core, log, own = () => false) {
  const out = [], still = about(log, own)
  const flush = (box) => {
    const n = core.fold_take(...box)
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
      for (const box of boxesOf(JSON.parse(f.subarray(12).toString('utf8')))) flush(box)
      out.push({ was, frame: f })
      return
    }
    const w = wordsOf(f), records = recordsOf(w), left = own(was) ? records : records.filter(([i]) => !SEEN.has(w[i]) && (!OF_BODY.has(w[i]) || still(was, w[i + 2])))
    if (own(was) || (left.length === records.length && !left.some(([i]) => w[i] === EDIT))) {
      for (const [i] of left) if (w[i] === EDIT || w[i] === EDIT_BOXES) flush(w.subarray(i + 2, i + 8))
      out.push({ was, frame: f })
      return
    }
    // Its rows are held; what else it says stays where it was said.
    let rest = []
    const settle = () => { if (rest.length) out.push({ was: -1, frame: frame(LOG, 0, Buffer.concat([f.subarray(12, 28), ...rest])) }); rest = [] }
    for (const [i, end] of left) {
      if (w[i] === EDIT) {
        const n = end - i - 8, at = core.edits_room(n)
        new Int32Array(core.memory.buffer, at, n).set(w.subarray(i + 8, end))
        core.fold_put(n)
        continue
      }
      if (w[i] === EDIT_BOXES) { settle(); flush(w.subarray(i + 2, i + 8)) }
      rest.push(f.subarray(28 + i * 4, 28 + end * 4))
    }
    settle()
  })
  flush(ALL)
  return out
}

/** All of some bytes, in an open file from a place on. */
const writeAll = (fd, bytes, at) => { for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done, at + done) }

/** What a PACKED frame carries for a LOG frame: how long that frame's words are, and the words, deflated. */
export const pack = (f) => { const size = Buffer.alloc(4); size.writeUInt32LE(f.length - 12); return Buffer.concat([size, deflateRawSync(f.subarray(12), { level: 6 })]) }

const framesOf = (all) => { const out = []; for (let at = 0; at + 12 <= all.length;) { const end = at + 12 + all.readUInt32LE(at + 8); if (end > all.length) break; out.push(all.subarray(at, end)); at = end } return out }

/** The files folds of a world's file were being written to when a server was stopped: no use to anyone. */
export function sweep(file) {
  for (const name of readdirSync(dirname(file))) if (name.startsWith(`${basename(file)}.fold-`)) rmSync(join(dirname(file), name), { force: true })
}

/**
 * Folds the first `bytes` of a world's file, which are `count` frames, on a thread of its own, into a file no other
 * fold writes to. `own`: which of its frames belong to something that will go whole. `done` is null if it was let go
 * (`stop`), and else {into, size: that file; frames: the new ones, numbered; was: which of the old each is, or -1;
 * packs: what is sent for the ones made here}.
 */
export function folded({ core, file, bytes, count, own }) {
  const into = `${file}.fold-${randomUUID()}`, thread = new Worker(new URL(import.meta.url), { workerData: { folds: { core, file, bytes, count, own, into } } })
  const done = new Promise((resolve, reject) => {
    thread.on('message', ({ all, was, packs }) => resolve({ into, size: all.byteLength, frames: framesOf(Buffer.from(all)), was, packs: packs.map((p) => p && Buffer.from(p)) }))
    thread.on('error', reject)
    thread.on('exit', () => resolve(null))
  })
  return { done, into, stop: () => thread.terminate() }
}

/**
 * Puts a folded file in the place of the world's, with what was done meanwhile behind it. It is on the disk whole
 * before it takes that place, and one that is not all there never does: then this throws, and the world's is as it was.
 */
export function install({ into, size }, tail, file) {
  const fd = openSync(into, 'r+')
  try {
    if (fstatSync(fd).size !== size) throw new Error(`the folded file is ${fstatSync(fd).size} bytes and not ${size}`)
    writeAll(fd, tail, size)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  renameSync(into, file)
}

if (!isMainThread && workerData?.folds) {
  const { core, file, bytes, count, own, into } = workerData.folds, { instance } = await WebAssembly.instantiate(core, {}), owned = new Set(own), log = framesOf(readFileSync(file).subarray(0, bytes))
  if (log.length !== count || log.reduce((n, f) => n + f.length, 0) !== bytes) throw new Error(`the file is not what the world has done: ${log.length} frames of ${count}`)
  const made = fold(instance.exports, log, (i) => owned.has(i)), all = Buffer.concat(made.map(({ frame: f }) => f))
  let at = 0
  made.forEach(({ frame: f }, n) => { all.writeUInt32LE(n, at + 4); at += f.length })
  const fd = openSync(into, 'wx')
  try { writeAll(fd, all, 0); fsyncSync(fd) } finally { closeSync(fd) }
  parentPort.postMessage({ all: Uint8Array.from(all).buffer, was: made.map((m) => m.was), packs: made.map((m) => (m.was < 0 && m.frame.length > 4096 && m.frame.length <= PACKED_MOST ? Uint8Array.from(pack(m.frame)) : null)) })
}
