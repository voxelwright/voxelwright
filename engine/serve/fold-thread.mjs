// The thread a world's file is folded on (#2447; the work itself is fold.mjs): it reads the file, and writes what is to
// take its place beside it. For a server that has a disk; world-host.mjs is given `folded` by whoever starts it.

import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readSync } from 'node:fs'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { deflateRawSync } from 'node:zlib'
import { fold } from './fold.mjs'
import { PACKED_MOST } from './protocol.mjs'
import { writeAll } from './world-file.mjs'

/** What a PACKED frame carries for a LOG frame: how long that frame's words are, and the words, deflated. */
export const pack = (f) => { const size = Buffer.alloc(4); size.writeUInt32LE(f.length - 12); return Buffer.concat([size, deflateRawSync(f.subarray(12), { level: 6 })]) }

const framesOf = (all) => { const out = []; for (let at = 0; at + 12 <= all.length;) { const end = at + 12 + all.readUInt32LE(at + 8); if (end > all.length) break; out.push(all.subarray(at, end)); at = end } return out }

/**
 * Folds the first `bytes` of a world's file, which are `count` frames, on a thread of its own, into a file no other
 * fold writes to. `own`: which of its frames belong to something that will go whole. `mended`, where the world mends itself:
 * what was mended and is still in it (mended.mjs `lend`), which goes. `done` is null if it was let go
 * (`stop`), and else {into, size: that file; frames: the new ones, numbered; was: which of the old each is, or -1;
 * packs: what is sent for the ones made here}.
 */
export function folded({ core, file, bytes, count, own, mended = null }) {
  const into = `${file}.fold-${randomUUID()}`, thread = new Worker(new URL(import.meta.url), { workerData: { folds: { core, file, bytes, count, own, mended, into } } })
  const done = new Promise((resolve, reject) => {
    thread.on('message', ({ all, was, packs }) => resolve({ into, size: all.byteLength, frames: framesOf(Buffer.from(all)), was, packs: packs.map((p) => p && Buffer.from(p.buffer)) }))
    thread.on('error', reject)
    thread.on('exit', () => resolve(null))
  })
  return { done, into, stop: () => thread.terminate() }
}

/** What the fold's thread does. */
async function work({ core, file, bytes, count, own, mended, into }) {
  const { instance } = await WebAssembly.instantiate(core, {}), owned = new Set(own)
  const read = Buffer.alloc(bytes), was = openSync(file, 'r')
  try { for (let at = 0, n; at < bytes && (n = readSync(was, read, at, bytes - at, at)); at += n); } finally { closeSync(was) }
  let log = framesOf(read), from = log.map((_, i) => i)
  if (log.length !== count || log.reduce((n, f) => n + f.length, 0) !== bytes) throw new Error(`the file is not what the world has done: ${log.length} frames of ${count}`)
  if (mended?.length) {
    const { shorter } = await import('./mended.mjs'), cuts = shorter(log, mended, undefined, (i) => owned.has(i))
    let step
    do step = cuts.next(); while (!step.done)
    from = from.filter((i) => step.value[i])
    log = step.value.filter(Boolean)
  }
  const made = fold(instance.exports, log, (i) => owned.has(from[i]), !!mended), all = Buffer.from(new ArrayBuffer(made.reduce((n, { frame: f }) => n + f.length, 0)))
  let at = 0
  made.forEach(({ frame: f }, n) => { all.set(f, at); all.writeUInt32LE(n, at + 4); at += f.length })
  const packs = made.map((m) => (m.was < 0 && m.frame.length > 4096 && m.frame.length <= PACKED_MOST ? Uint8Array.from(pack(m.frame)) : null))
  const to = openSync(into, 'wx')
  try { writeAll(to, all, 0); fsyncSync(to) } finally { closeSync(to) }
  // (Given over, not copied: they are as big as the world is.)
  parentPort.postMessage({ all: all.buffer, was: made.map((m) => (m.was < 0 ? -1 : from[m.was])), packs }, [all.buffer, ...packs.flatMap((p) => (p ? [p.buffer] : []))])
}
if (!isMainThread && workerData?.folds) work(workerData.folds)
