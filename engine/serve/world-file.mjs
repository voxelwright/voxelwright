// A world's file as a file (#2447): how another takes its place, and what is kept of it when something of it is bad. It is
// all there is of what people did to a world, so it is never written over: what is to be the file is written beside it,
// seen onto the disk, and only then takes its name. A server killed at any moment, or out of room, has the old or the new.
//
// A world's host (world-host.mjs) touches the disk through `onDisk` alone, which it is given, so that a world can be kept
// where there is no disk: whoever keeps it there gives it one of the same names, and holds to what each says.

import { appendFileSync, closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** What the file is written to while it is written anew. */
export const partOf = (file) => `${file}.part`

/** All of some bytes, in an open file from a place on. */
export const writeAll = (fd, bytes, at) => { for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done, at + done) }

/**
 * Has a file written beside the world's take its place, with `tail` behind what is in it, all of it on the disk first.
 * `size`: how big it was made; one that is not all there never takes that place, and the world's is as it was.
 */
export function takePlace(made, file, tail = Buffer.alloc(0), size = undefined) {
  const fd = openSync(made, 'r+')
  try {
    const is = fstatSync(fd).size
    if (size !== undefined && is !== size) throw new Error(`the file made is ${is} bytes and not ${size}`)
    writeAll(fd, tail, is)
    // (Whoever may read the one may read the other.)
    if (existsSync(file)) fchmodSync(fd, statSync(file).mode & 0o777)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  renameSync(made, file)
}

/** Has the world's file be these bytes, all of them on the disk first. */
export function rewrite(file, bytes) {
  const part = partOf(file)
  try { writeFileSync(part, bytes); takePlace(part, file, undefined, bytes.length) } catch (e) { rmSync(part, { force: true }); throw e }
}

/**
 * Keeps what of a world's file cannot be read, before the file is written anew without it: the bad end of it, or, with
 * good after bad, a copy of all of it as it was. Answers what is to be said of it.
 */
export function setAside(file, all, bad) {
  const ends = bad.length === 1 && bad[0][1] === all.length, to = `${file}.${ends ? 'bad' : 'was'}-${Date.now()}`, size = bad.reduce((n, [a, b]) => n + b - a, 0)
  const fd = openSync(to, 'wx')
  try { writeAll(fd, ends ? all.subarray(bad[0][0]) : all, 0); fsyncSync(fd) } finally { closeSync(fd) }
  return ends ? `ended in ${size} bytes that cannot be read, now in ${to}; all before them is kept` : `had ${size} bytes in ${bad.length} place${bad.length > 1 ? 's' : ''} that cannot be read: they were passed over, all else is kept, and the file as it was is ${to}`
}

/** What a world's file is written to while it is made shorter by what has been mended (mended.mjs). */
export const shorterOf = (file) => `${file}.shorter`
/** The files that were being written to take the place of a world's when its server was stopped: no use to anyone. */
export function sweep(file) {
  for (const name of readdirSync(dirname(file))) if (name.startsWith(`${basename(file)}.fold-`)) rmSync(join(dirname(file), name), { force: true })
  for (const f of [shorterOf(file), partOf(file)]) rmSync(f, { force: true })
}

/** Has a file be these bytes, all at once: a stop half way leaves the old one. (It is not waited for till they are on the disk.) */
export const replace = (file, bytes) => { writeFileSync(`${file}.part`, bytes); renameSync(`${file}.part`, file) }

/** A world's file, and the small ones beside it. */
function worldFile(file) {
  mkdirSync(dirname(file), { recursive: true })
  return {
    /** What it is called, where the server says something of it, and to the thread that folds it. */
    name: file,
    /** When it was last written, ms, or null if there is none yet. */
    written: () => (existsSync(file) ? statSync(file).mtimeMs : null),
    /** All of it, or null if there is none yet. */
    read: () => (existsSync(file) ? readFileSync(file) : null),
    append: (bytes) => appendFileSync(file, bytes),
    /** Has it be these bytes: seen onto the disk before they take its place (`rewrite`), or at once, for a world that is running (`replace`). */
    rewrite: (bytes) => rewrite(file, bytes),
    replace: (bytes) => replace(file, bytes),
    /** Keeps what of it cannot be read, and answers what is to be said of that. */
    setAside: (all, bad) => setAside(file, all, bad),
    /** Clears away what a stopped server left half made. */
    sweep: () => sweep(file),
    /** Another that is made beside it to take its place: `shorter` names the one that is written a piece at a time (`open`: {writeFile, sync, close}); a fold names its own. */
    shorter: shorterOf(file),
    open: (made) => open(made, 'w'),
    take: (made, tail, size) => takePlace(made, file, tail, size),
    drop: (made) => rmSync(made, { force: true }),
    /** Something small remembered beside it, by its name: `read` throws, or answers null, where there is nothing to be read. */
    beside: (what) => ({ read: () => readFileSync(`${file}.${what}`, 'utf8'), write: (bytes) => replace(`${file}.${what}`, bytes) }),
  }
}

/** The disk as a host of worlds has it: a world's file (`world`), and whether a look's finer cells are kept (`fine`, by their hash). */
export const onDisk = (fineDir = '') => ({ world: worldFile, fine: (key) => existsSync(join(fineDir, `${key}.gz`)) })
