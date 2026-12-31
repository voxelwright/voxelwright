// The city's junction graph for a release (#704, guide/macro-routing.md): bay/junction_graph.py folds the release's
// own street graphs (its manifest's `graph`, one file a square) into the VJG1 file a race routes rivals and police on.
// sf/build.ts writes it beside the road's marks as `bay/junctions.bin`; test/junction-release.mjs checks it.
//
// Folding the 155 squares takes about 10 s, so the result is kept by what it is made from: the exporter's source and
// the digests the manifest gives each square's graph. A build of the same release folds once.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TileList } from './place-rules.ts'

const EXPORTER = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bay', 'junction_graph.py')
/** The file's name among the bay's files (bay.ts `bayFile`), as the realm record names it (`street.junctions`). */
export const JUNCTIONS_FILE = 'junctions.bin'

/** The squares a VJG1 file says it was folded from, or throws when it is not one. */
export function junctionSquares(bytes: Buffer) {
  if (bytes.length < 32 || bytes.toString('latin1', 0, 4) !== 'VJG1') throw new Error('not a VJG1 junction graph')
  return bytes.readUInt32LE(8)
}

/**
 * The junction graph of the release in `releaseDir` (the folder its manifest is in), folded from its `graph/` files.
 * Throws, saying what to do, when the release names no street graphs or the fold covers fewer squares than it lists.
 */
export function junctionsFor(releaseDir: string, { cache = join(homedir(), '.village', 'engine', 'sf', 'junctions') } = {}) {
  // The release's own manifest: a file for each square's street graph, if it has them.
  const manifest: { graph?: TileList } = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
  const squares = Object.entries(manifest.graph ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  if (!squares.length) throw new Error(`${releaseDir}/manifest.json lists no street graphs (graph): a release without them has no junction graph for races`)
  const key = createHash('sha256').update(readFileSync(EXPORTER)).update(JSON.stringify(squares.map(([k, r]) => [k, r.sha256]))).digest('hex').slice(0, 24)
  const kept = join(cache, `${key}.bin`)
  let folded = false
  if (!existsSync(kept)) {
    mkdirSync(cache, { recursive: true })
    const part = `${kept}.${process.pid}.vjg`
    execFileSync('python3', [EXPORTER, join(releaseDir, 'graph'), part], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    renameSync(part, kept)
    folded = true
  }
  const bytes = readFileSync(kept), n = junctionSquares(bytes)
  if (n !== squares.length) throw new Error(`the junction graph covers ${n} squares, the release lists ${squares.length} (${kept}: delete it and build again)`)
  return { bytes, squares: n, folded }
}
