// A world's file as a file (#2447): how another takes its place, and how it is read when something of it is bad. It is all
// there is of what people did to a world, so it is never written over: what is to be the file is written beside it,
// seen onto the disk, and only then takes its name. A server killed at any moment, or out of room, has the old or the new.

import { closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync, type PathLike } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ECHO, LOG, kept, type Kept } from './protocol.ts'

/** What the file is written to while it is written anew. */
export const partOf = (file: string) => `${file}.part`

/** All of some bytes, in an open file from a place on. */
export const writeAll = (fd: number, bytes: Uint8Array, at: number) => { for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done, at + done) }

/**
 * Has a file written beside the world's take its place, with `tail` behind what is in it, all of it on the disk first.
 * `size`: how big it was made; one that is not all there never takes that place, and the world's is as it was.
 */
export function takePlace(made: PathLike, file: PathLike, tail: Uint8Array = Buffer.alloc(0), size: number | undefined = undefined) {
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
export function rewrite(file: string, bytes: Uint8Array) {
  const part = partOf(file)
  try { writeFileSync(part, bytes); takePlace(part, file, undefined, bytes.length) } catch (e) { rmSync(part, { force: true }); throw e }
}

/** Where it is written which release's rebuilt buildings, and which core of the server's, a world's file was made on. An ordinary world has none. */
export const releaseOf = (file: string) => `${file}.release.json`

/** A world's file that may not be opened on this release: `why` says it without the file's place, for whoever asked from a page. */
class NotOfRelease extends Error {
  declare why: string
  constructor(file: string, why: string) { super(`${file}: ${why}. Nothing of it was changed. See "Rebuilt buildings" in guide/hosting.md`); this.why = `this world is not opened: ${why}` }
}

/** The release whose buildings were rebuilt, and the core a server runs its worlds on, each by its digest. */
export interface Stands { release: string; core: string }

/** What a world's file is bound to, or null. Version 1 named no core. */
function boundTo(file: string): { release: string; core: string | null } | null {
  let is
  try { is = readFileSync(releaseOf(file), 'utf8') } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new NotOfRelease(file, `its .release.json cannot be read (${(e as NodeJS.ErrnoException).code})`) }
  try { is = JSON.parse(is) } catch { is = null }
  const digest = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  if (!digest(is?.release) || !(is.version === 1 || (is.version === 2 && digest(is.core)))) throw new NotOfRelease(file, 'its .release.json cannot be read')
  return { release: is.release, core: is.version === 2 ? is.core : null }
}

/**
 * Where a server that keeps rebuilt cities apart (server.mjs --separate-building-worlds) has its world: the file it was
 * given where `stands` is null (an ordinary city or the town), else one for that release and core alone, always the same
 * and beside the given one, which is not opened. All that is named after a world's file, its realms among them, goes
 * with it. The digests are whole, so no two cities share a folder, and `bindRelease` still looks at what is in it.
 * Throws where the given file is itself bound to rebuilt buildings: the flag would hide that world behind a new one.
 */
export function apartFrom(file: string, stands: Stands | null) {
  if (!stands) return file
  const bound = boundTo(file)
  if (bound) throw new NotOfRelease(file, `it was made on the rebuilt buildings of release ${bound.release.slice(0, 12)}, and --separate-building-worlds takes the file of an ordinary world. Start it without that flag, or name another file`)
  return join(`${file.replace(/\.log$/, '')}.rebuilt`, stands.release, stands.core, basename(file))
}

/**
 * What a dedicated server says of people's work when it ends for a newer version. One that keeps rebuilt cities `apart`
 * may start again in a city, or with a core, that has another world: what they built is kept, and need not be there.
 */
export const partingWords = (apart: boolean | undefined): { soon: string; end: string } => apart
  ? { soon: 'What you built stays saved on the server, but the city may start fresh.', end: 'it is starting again with a new version. Join again in a minute. What you built stays saved on the server, but the city may start fresh' }
  : { soon: 'What you built is kept.', end: 'it is starting again with a new version. Join again in a minute: what you built is kept' }

/**
 * Binds worlds' files to the release this server stands on (#2580), before anything reads, tidies or writes them. What is
 * in a file was done to one city: replayed on other buildings, its holes and walls are in the wrong places. `stands` is
 * null for an ordinary city or the town, else {release, core}: the release whose buildings were rebuilt (ground.mjs
 * `buildings`), and the core this server runs its worlds on. That is the server's own build and seldom the one the
 * release pins for its pages, and it may stand the same rules differently too. A new or empty world is bound to both; one
 * bound to another of either, or one with something in it that names none, throws. All are looked at before any is bound,
 * so a refusal writes nothing. With neither a release nor a mark, nothing is done.
 */
export function bindRelease(files: readonly string[], stands: Stands | null) {
  const { release = null, core = null } = stands ?? {}
  const fresh = []
  for (const file of files) {
    const bound = boundTo(file)
    if (!bound && !release) continue
    if (bound && bound.release !== release) throw new NotOfRelease(file, `it was made on release ${bound.release.slice(0, 12)}, and this server stands on ${release ? `release ${release.slice(0, 12)}` : 'a city without its buildings'}`)
    if (bound?.core === core) continue
    if (bound) throw new NotOfRelease(file, bound.core
      ? `it was made on this release with the server core ${bound.core.slice(0, 12)}, and this server runs core ${core!.slice(0, 12)}. Start it with the server it was made with, or give this one a new file`
      : 'it was bound to this release before the server\'s core was recorded, so nothing says which core its changes were made with')
    // (What heals in a world is kept beside it, and is put back into the city as the file is.)
    if ([file, `${file}.anchors.json`].some((f) => existsSync(f) && statSync(f).size)) throw new NotOfRelease(file, `it holds changes and names no release, and this server stands on the rebuilt buildings of release ${release!.slice(0, 12)}`)
    fresh.push(file)
  }
  for (const file of fresh) {
    mkdirSync(dirname(file), { recursive: true })
    rewrite(releaseOf(file), Buffer.from(`${JSON.stringify({ version: 2, release, core })}\n`))
  }
}

/** A frame that was read: where it ends, its kind, and what `kept` has of it (null: nothing worth keeping). */
export interface Read { end: number; kind: number; is: Kept | null; bad?: undefined }
/** Bytes that cannot be read: from one place in the file to another. */
export type Bad = [from: number, to: number]

/** The frame at a place in a file, or null if there is none that can be read. */
function frameAt(all: Buffer, at: number): Read | null {
  if (at + 12 > all.length) return null
  const kind = all.readUInt32LE(at), end = at + 12 + all.readUInt32LE(at + 8)
  if ((kind !== ECHO && kind !== LOG) || end > all.length) return null
  try { return { end, kind, is: kept(kind, all.subarray(at + 12, end)) } } catch { return null }
}

/**
 * Where the next good frame is after a bad one at `at`, or the file's end. The bad one's length is gone by if a good
 * frame follows there; else its length is bad too, and the next is known by its number, which is how many are before it.
 */
function goodAfter(all: Buffer, at: number, n: number) {
  const end = at + 12 <= all.length ? at + 12 + all.readUInt32LE(at + 8) : Infinity
  if (end < all.length && frameAt(all, end)) return end
  for (let p = at + 1; p + 12 <= all.length; p++) {
    if ((all[p] !== ECHO && all[p] !== LOG) || all[p + 1] || all[p + 2] || all[p + 3]) continue
    const is = all.readUInt32LE(p + 4)
    if (is > n && is <= n + (p - at) / 12 + 1 && frameAt(all, p)) return p
  }
  return all.length
}

/** What a world's file holds, in order: each frame, and what cannot be read as `bad`. */
export function* framesIn(all: Buffer): Generator<Read | { bad: Bad; kind?: undefined; is?: undefined }, void> {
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
export function setAside(file: string, all: Buffer, bad: readonly Bad[]): string {
  const ends = bad.length === 1 && bad[0][1] === all.length, to = `${file}.${ends ? 'bad' : 'was'}-${Date.now()}`, size = bad.reduce((n, [a, b]) => n + b - a, 0)
  const fd = openSync(to, 'wx')
  try { writeAll(fd, ends ? all.subarray(bad[0][0]) : all, 0); fsyncSync(fd) } finally { closeSync(fd) }
  return ends ? `ended in ${size} bytes that cannot be read, now in ${to}; all before them is kept` : `had ${size} bytes in ${bad.length} place${bad.length > 1 ? 's' : ''} that cannot be read: they were passed over, all else is kept, and the file as it was is ${to}`
}
