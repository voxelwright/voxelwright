// A world's file as a file (#2447): how another takes its place, and how it is read when something of it is bad. It is all
// there is of what people did to a world, so it is never written over: what is to be the file is written beside it,
// seen onto the disk, and only then takes its name. A server killed at any moment, or out of room, has the old or the new.

import { closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { ECHO, LOG, kept } from './protocol.mjs'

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

/** Has the world's file be these bytes. */
export function rewrite(file, bytes) {
  const part = partOf(file)
  try { writeFileSync(part, bytes); takePlace(part, file, undefined, bytes.length) } catch (e) { rmSync(part, { force: true }); throw e }
}

/** Where it is written which release's rebuilt buildings a world's file was made on. An ordinary world has none. */
export const releaseOf = (file) => `${file}.release.json`

/** A world's file that may not be opened on this release: `why` says it without the file's place, for whoever asked from a page. */
class NotOfRelease extends Error {
  constructor(file, why) { super(`${file}: ${why}. Nothing of it was changed. See "Rebuilt buildings" in guide/hosting.md`); this.why = `this world is not opened: ${why}` }
}

/** The release a world's file is bound to, or null. */
function boundTo(file) {
  let is
  try { is = readFileSync(releaseOf(file), 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw new NotOfRelease(file, `its .release.json cannot be read (${e.code})`) }
  try { is = JSON.parse(is) } catch { is = null }
  if (is?.version !== 1 || !/^[0-9a-f]{64}$/.test(is.release)) throw new NotOfRelease(file, 'its .release.json cannot be read')
  return is.release
}

/**
 * Binds worlds' files to the release this server stands on (#2580), before anything reads, tidies or writes them. What is
 * in a file was done to one city: replayed on other buildings, its holes and walls are in the wrong places. `release` is
 * the one whose buildings were rebuilt (ground.mjs `buildings`), or null for an ordinary city or the town. A new or empty
 * world is bound to it; one bound to another, or one with something in it that names none, throws. All are looked at
 * before any is bound, so a refusal writes nothing. With no release and no mark, nothing is done.
 */
export function bindRelease(files, release) {
  const fresh = []
  for (const file of files) {
    const bound = boundTo(file)
    if (bound === release) continue
    if (bound) throw new NotOfRelease(file, `it was made on release ${bound.slice(0, 12)}, and this server stands on ${release ? `release ${release.slice(0, 12)}` : 'a city without its buildings'}`)
    // (What heals in a world is kept beside it, and is put back into the city as the file is.)
    if ([file, `${file}.anchors.json`].some((f) => existsSync(f) && statSync(f).size)) throw new NotOfRelease(file, `it holds changes and names no release, and this server stands on the rebuilt buildings of release ${release.slice(0, 12)}`)
    fresh.push(file)
  }
  for (const file of fresh) {
    mkdirSync(dirname(file), { recursive: true })
    rewrite(releaseOf(file), Buffer.from(`${JSON.stringify({ version: 1, release })}\n`))
  }
}

/** The frame at a place in a file: {end, kind, is: what `kept` has of it}, or null if there is none that can be read. */
function frameAt(all, at) {
  if (at + 12 > all.length) return null
  const kind = all.readUInt32LE(at), end = at + 12 + all.readUInt32LE(at + 8)
  if ((kind !== ECHO && kind !== LOG) || end > all.length) return null
  try { return { end, kind, is: kept(kind, all.subarray(at + 12, end)) } } catch { return null }
}

/**
 * Where the next good frame is after a bad one at `at`, or the file's end. The bad one's length is gone by if a good
 * frame follows there; else its length is bad too, and the next is known by its number, which is how many are before it.
 */
function goodAfter(all, at, n) {
  const end = at + 12 <= all.length ? at + 12 + all.readUInt32LE(at + 8) : Infinity
  if (end < all.length && frameAt(all, end)) return end
  for (let p = at + 1; p + 12 <= all.length; p++) {
    if ((all[p] !== ECHO && all[p] !== LOG) || all[p + 1] || all[p + 2] || all[p + 3]) continue
    const is = all.readUInt32LE(p + 4)
    if (is > n && is <= n + (p - at) / 12 + 1 && frameAt(all, p)) return p
  }
  return all.length
}

/** What a world's file holds, in order: {kind, is} for each frame, `is` what `kept` has of it (null: nothing worth keeping), and {bad: [from, to]} for what cannot be read. */
export function* framesIn(all) {
  // `n`: the number of the frame before.
  for (let at = 0, n = -1; at < all.length;) {
    const f = frameAt(all, at)
    if (f) { n = all.readUInt32LE(at + 4); at = f.end; yield f; continue }
    const to = goodAfter(all, at, n)
    yield { bad: [at, to] }
    at = to
  }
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
