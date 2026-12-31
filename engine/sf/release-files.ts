// How the realm's build puts the city's files and their Brotli copies in its output without writing them again (#2423).
//
// They are immutable and named by their content, and they lie in ~/.village. Each goes to the output the cheapest way
// the disk allows: sharing blocks (a reflink: btrfs, XFS, APFS), whose bytes are the output's own once either side is
// written; else a hard link (ext4, a deploy's runner), whose bytes ARE the original's; else a copy (another disk).
//
// So nothing may write in place to a file of the output that this placed. The build writes inside the release's folder
// with `writeApart`, which gives the name a new file, and ends with `changed()`, which looks at every original that
// was hard-linked: one written since the build began fails it.
import { constants, copyFileSync, linkSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'

/** A way to put a file in the output. */
export type Way = 'reflink' | 'link' | 'copy'
export const WAYS: readonly Way[] = ['reflink', 'link', 'copy']
const PLACE: Record<Way, (from: string, to: string) => void> = {
  reflink: (from, to) => copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE),
  // link(2) would link a symbolic link itself: a staged release shares folders and files between generations by them.
  link: (from, to) => linkSync(realpathSync(from), to),
  copy: (from, to) => copyFileSync(from, to),
}

/** A placer of immutable files. `ways` is tried in order; one the disk refuses is not tried again for that disk. */
export function releaseFiles(ways = WAYS) {
  const refused = new Set<string>(), linked = new Map<string, { size: bigint; mtime: bigint }>(), counts = Object.fromEntries(WAYS.map((w) => [w, 0])) as Record<Way, number>
  const made = new Set<string>()
  const place = (from: string, to: string) => {
    const dir = dirname(to)
    if (!made.has(dir)) { mkdirSync(dir, { recursive: true }); made.add(dir) }
    const was = statSync(from, { bigint: true })
    // Never through an existing name: a copy onto a linked file would write its original.
    rmSync(to, { force: true })
    let last: unknown
    for (const way of ways) {
      if (refused.has(`${way} ${was.dev}`)) continue
      try { PLACE[way](from, to) } catch (error) {
        last = error
        // One file with too many links says nothing of the next.
        if ((error as NodeJS.ErrnoException).code !== 'EMLINK') refused.add(`${way} ${was.dev}`)
        rmSync(to, { force: true })
        continue
      }
      counts[way]++
      if (way === 'link') linked.set(from, { size: was.size, mtime: was.mtimeNs })
      return way
    }
    throw last ?? new Error(`no way to place ${from}`)
  }
  /** A folder's files, and those of the folders it links to, but for names that start with a dot. */
  const placeTree = (from: string, to: string) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const src = join(from, entry.name), dst = join(to, entry.name)
      if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(src).isDirectory())) placeTree(src, dst)
      else place(src, dst)
    }
  }
  /** The hard-linked originals that are not as they were when they were linked (a link itself moves only ctime). */
  const changed = () => [...linked].filter(([from, was]) => {
    const now = statSync(from, { bigint: true, throwIfNoEntry: false })
    return !now || now.size !== was.size || now.mtimeNs !== was.mtime
  }).map(([from]) => from)
  const said = () => WAYS.filter((w) => counts[w]).map((w) => `${counts[w]} ${{ reflink: 'sharing blocks', link: 'hard-linked', copy: 'copied' }[w]}`).join(', ')
  return { place, placeTree, changed, counts, said }
}

/** Writes `path` as a file of its own, never into the file that has the name now (which may be a hard link). */
export function writeApart(path: string, body: Uint8Array | string) {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  writeFileSync(path, body, { flag: 'wx' })
}

/** The SHA-256 of each file's bytes followed by `tail`, in the order given, read by `workers` threads. */
export async function sumFiles(files: readonly string[], tail: string, workers: number): Promise<string[]> {
  const sums = new Array<string>(files.length), batch = 16
  const code = `
    const { parentPort, workerData: { tail } } = require('node:worker_threads')
    const { createHash } = require('node:crypto'), { readFileSync } = require('node:fs')
    parentPort.on('message', (paths) => parentPort.postMessage(paths.map((p) => createHash('sha256').update(readFileSync(p)).update(tail).digest('hex'))))`
  let next = 0
  const run = () => new Promise<void>((done, failed) => {
    if (next >= files.length) return done()
    const worker = new Worker(code, { eval: true, workerData: { tail } })
    let at: number
    const more = () => {
      if (next >= files.length) { void worker.terminate(); return done() }
      at = next; next += batch
      worker.postMessage(files.slice(at, at + batch))
    }
    worker.on('message', (got: string[]) => { got.forEach((sum, i) => { sums[at + i] = sum }); more() })
    worker.on('error', (error) => { next = files.length; void worker.terminate(); failed(error) })
    more()
  })
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, Math.ceil(files.length / batch))) }, run))
  return sums
}
