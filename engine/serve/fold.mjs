// A world's file made short (#2447): all that was done to its cells, as the last word on each.
//
// A page that joins is told all that a world has kept, and most of what is done to cells is done one at a time (a fire)
// or again and again (rubble). One evening's grass fire was 122 MB, and nobody could join after it. Folded, the same
// cells are 18 MB, and 4 MB as they are sent (`PACKED`). What a cell is at the end does not change by a bit.
//
// What must stay in order does: a blast is done again to whatever stands there, and a made thing's cells are its own.
// Before each of those, what was done to the cells it may reach is said, and all else goes on waiting for its last word.
//
// It is seconds of work, so it is done on a thread of its own (`folded`), by the core (core/src/fold.rs).

import { readFileSync, writeFileSync } from 'node:fs'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { deflateRawSync } from 'node:zlib'
import { blocksOf, reach, worldRows } from '../anchor-zones.mjs'
import { ECHO, LOG, boxRound, frame, words } from './protocol.mjs'

/** Records of the core's (bodies/mod.rs) that write cells: rows, which are folded, and boxes, which stay as they are. */
const EDIT = 1, EDIT_BOXES = 15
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

/**
 * The frames of a world's log, folded: each {was, frame}, where `was` is which frame of the log it is, untouched, or
 * -1 for one that is made here. `own(i)`: whether a frame belongs to something that will be taken out of the log whole.
 */
export function fold(core, log, own = () => false) {
  const out = []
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
    const w = new Int32Array(f.buffer.slice(f.byteOffset + 28, f.byteOffset + f.length)), records = []
    for (let i = 0; i < w.length; i += 2 + w[i + 1]) records.push([i, i + 2 + w[i + 1]])
    if (own(was) || !records.some(([i]) => w[i] === EDIT)) {
      for (const [i] of records) if (w[i] === EDIT || w[i] === EDIT_BOXES) flush(w.subarray(i + 2, i + 8))
      out.push({ was, frame: f })
      return
    }
    // Its rows are held; what else it says stays where it was said.
    let rest = []
    const settle = () => { if (rest.length) out.push({ was: -1, frame: frame(LOG, 0, Buffer.concat([f.subarray(12, 28), ...rest])) }); rest = [] }
    for (const [i, end] of records) {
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

/** What a PACKED frame carries for a LOG frame: how long that frame's words are, and the words, deflated. */
export const pack = (f) => { const size = Buffer.alloc(4); size.writeUInt32LE(f.length - 12); return Buffer.concat([size, deflateRawSync(f.subarray(12), { level: 6 })]) }

const framesOf = (all) => { const out = []; for (let at = 0; at + 12 <= all.length;) { const end = at + 12 + all.readUInt32LE(at + 8); if (end > all.length) break; out.push(all.subarray(at, end)); at = end } return out }

/**
 * Folds the first `bytes` of a world's file into another file, on a thread of its own. `own`: which of its frames
 * belong to something that will go whole. `stop()` lets it go; `done` is then null, and else {frames: the new ones,
 * numbered; was: which of the old each is, or -1; packs: what is sent for the ones made here}.
 */
export function folded({ core, file, bytes, own, into }) {
  const thread = new Worker(new URL(import.meta.url), { workerData: { folds: { core, file, bytes, own, into } } })
  const done = new Promise((resolve, reject) => {
    thread.on('message', ({ all, was, packs }) => resolve({ frames: framesOf(Buffer.from(all)), was, packs: packs.map((p) => p && Buffer.from(p)) }))
    thread.on('error', reject)
    thread.on('exit', () => resolve(null))
  })
  return { done, stop: () => thread.terminate() }
}

if (!isMainThread && workerData?.folds) {
  const { core, file, bytes, own, into } = workerData.folds, { instance } = await WebAssembly.instantiate(core, {}), owned = new Set(own)
  const made = fold(instance.exports, framesOf(readFileSync(file).subarray(0, bytes)), (i) => owned.has(i))
  const all = Buffer.concat(made.map(({ frame: f }) => f))
  let at = 0
  made.forEach(({ frame: f }, n) => { all.writeUInt32LE(n, at + 4); at += f.length })
  writeFileSync(into, all)
  parentPort.postMessage({ all: Uint8Array.from(all).buffer, was: made.map((m) => m.was), packs: made.map((m) => (m.was < 0 && m.frame.length > 4096 ? Uint8Array.from(pack(m.frame)) : null)) })
}
