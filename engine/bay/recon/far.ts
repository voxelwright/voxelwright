// Replace the surveyed skyline in a private, uncompressed release. FAR1
// stores the survey id in fewer bits on roofs than on vertical faces.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { packFaces, readFaces, type FarFaces, type FarListing } from '../../sf/far/codec.ts'
import { bundleHorizon, makePack, streamPacks } from '../../sf/stream-packs.ts'
import type { PackConfig } from '../../page/pack.ts'
import type { CityLandmark } from '../../sf/landmark-tiles.ts'
import type { Box, ReleaseFile, ReleasePointer } from '../../sf/place-rules.ts'
import type { WholeManifest } from '../../sf/shapes.ts'

/** Cells `a` up to `b` (exclusive) along x in the row at `z` (solid.py `spans`). */
export type Span = [a: number, b: number, z: number]
/** Where a rebuilt building stands: the box round its lot, and the cells of its plan. */
export interface Lot { lot: Box; plan: Span[] }
/** A rebuilt building as solid.py writes it, in the world's cells. */
export interface Solid extends Lot {
  /** The height its walls start from. */
  base: number
  /** Boxes of the shell nobody measured, high ends exclusive but for z, which is one row. */
  guessed: [x0: number, x1: number, y0: number, y1: number, z: number, kind: number][]
  /** What was measured, five numbers a run: x0, x1 (exclusive), y, z, kind (cells.py `runs`). */
  runs: number[]
  /** The release its lot was read from, where the survey named one. */
  release?: string | null
}
/** What packing a building in reads and changes of the realm's record in a built page (sf/build.ts `RealmRecord`). */
export interface ReconRealm {
  bay: { heroes: CityLandmark[] }
  pinned: { release: string }
  packs?: PackConfig & { hashes: Record<string, string> }
}
/** `sf/current.json` of a `--fast` build, with the list of files the page keeps for use offline. */
export interface FastPointer extends ReleasePointer {
  offline: { objects: (ReleaseFile & { wire: number })[]; manifestBytes: number; wire: number }
}
/** A far tile that a lot reaches: its record in the manifest, the faces to take out and those to put in. */
interface CutTile extends FarFaces { rec: ReleaseFile; remove: Set<number>; extra?: FarFaces }

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

// Keep complete runs at all seven detail cutoffs. Each cutoff is a count
// relative to the old start. A prefix sum remaps them without reordering.
export function spliceFaces({ head, words, n }: FarFaces, remove: ReadonlySet<number>, extra?: FarFaces) {
  const prefix = new Uint32Array(n + 1)
  const out = new Uint32Array(5 * (n - remove.size + (extra?.n ?? 0)))
  for (let i = 0; i < n; i++) {
    const keep = !remove.has(i)
    if (keep) out.set(words.subarray(i * 5, i * 5 + 5), prefix[i] * 5)
    prefix[i + 1] = prefix[i] + Number(keep)
  }
  // A section, or one of its runs: only a run has cutoffs.
  function remap(range: { start: number; count: number; lods?: number[] }) {
    const { start, count, lods } = range
    range.start = prefix[start]
    range.count = prefix[start + count] - range.start
    if (lods) range.lods = lods.map((c) => prefix[start + c] - range.start)
    return range.count > 0
  }
  head.sections = head.sections.filter(remap)
  for (const s of head.sections) s.runs = s.runs.filter(remap)
  if (extra) {
    out.set(extra.words, prefix[n] * 5)
    for (const s of extra.head.sections) {
      assert.equal(s.layer, 'hero')
      s.start += prefix[n]
      for (const run of s.runs) run.start += prefix[n]
      head.sections.push(s)
    }
  }
  return packFaces(head, new Uint8Array(out.buffer), !!head.delta)
}

function select(tiles: CutTile[], { plan, lot }: Lot) {
  const rows = new Map<number, [a: number, b: number][]>()
  for (const [a, b, z] of plan) {
    if (!rows.has(z)) rows.set(z, [])
    rows.get(z)!.push([a, b])
  }
  const votes = new Map<number, number>(), faces: { tile: CutTile; id: number; i: number }[] = []
  for (const tile of tiles) {
    const { words: w, head } = tile
    for (const s of head.sections) {
      if (s.layer !== 'far') continue
      assert(s.c0[0] === 1 && s.c2[2] === 1, 'rotated survey')
      for (let i = s.start; i < s.start + s.count; i++) {
        const k = i * 5, id = w[k + 4] & 0x7ffff
        if (!id) continue
        const x = s.pos[0] + s.cell * ((w[k] & 2047) + (w[k] >>> 22) / 2)
        const z = s.pos[2] + s.cell * (((w[k] >>> 11) & 2047) + (w[k + 2] & 1023) / 2)
        // Outlying eaves and rasterised walls can lie beyond the surveyed
        // ring. Limit id matching to the immediate neighbourhood.
        if (x < lot[0] - 80 || z < lot[1] - 80 || x > lot[2] + 80 || z > lot[3] + 80) continue
        faces.push({ tile, id, i })
        if (rows.get(Math.floor(z))?.some(([a, b]) => a <= x && x < b)) votes.set(id, (votes.get(id) ?? 0) + 1)
      }
    }
  }
  const [[id, count] = []] = [...votes].sort((a, b) => b[1] - a[1])
  // (Without a vote this is NaN, which fails.)
  assert(count! * 2 > [...votes.values()].reduce((a, b) => a + b, 0), 'ambiguous or missing FAR1 building')
  let removed = 0
  for (const f of faces) if (f.id === id) {
    assert(!f.tile.remove.has(f.i), 'two lots claim the same far building')
    f.tile.remove.add(f.i)
    removed++
  }
  console.log('FAR1 survey', id, 'removed', removed)
}

export function skyline(out: string, realm: ReconRealm, pointer: FastPointer, lots: Lot[]) {
  const sf = join(out, 'dist/sf'), dir = dirname(join(sf, pointer.manifest))
  // Every city release has a far model.
  const manifest: WholeManifest & { far: FarListing } = json(join(dir, 'manifest.json')), { far } = manifest
  const groups = streamPacks(manifest)
  bundleHorizon(groups, manifest)
  const src = join(out, 'hero-src'), dest = join(out, 'hero-far'), list = join(out, 'list.json')
  writeFileSync(list, JSON.stringify(realm.bay.heroes.slice(-lots.length)))
  const run = (name: string, ...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, '../../sf/far', name), ...args], { stdio: 'inherit' })
  run('heroes.ts', '--out', src, '--list', list, '--bundle', join(out, 'landmarks.bin'))
  run('pack.ts', '--heroes', src, '--squares', join(out, 'empty'), '--place', join(out, 'empty'), '--out', dest)
  const additions: FarListing = json(join(dest, 'far.json'))
  assert.equal(additions.size, far.size)
  assert.deepEqual(additions.lods, far.lods)
  const tiles = new Map<string, CutTile>()
  for (const solid of lots) {
    const [a, b, c, d] = solid.lot, near: CutTile[] = []
    for (let x = Math.floor((a - 80) / far.size); x <= Math.floor((c + 80) / far.size); x++) {
      for (let z = Math.floor((b - 80) / far.size); z <= Math.floor((d + 80) / far.size); z++) {
        const key = x + '_' + z
        assert(!far.landing?.tiles[key], 'landing cut needs its own rebuild')
        for (const rec of far.tiles[key] ?? []) if (rec) {
          if (!tiles.has(rec.path)) tiles.set(rec.path, { ...readFaces(readFileSync(join(dir, rec.path))), rec, remove: new Set() })
          near.push(tiles.get(rec.path)!)
        }
      }
    }
    select(near, solid)
  }
  assert(Object.keys(additions.tiles).length, 'empty skyline')
  for (const records of Object.values(additions.tiles)) for (const rec of records) if (rec) {
    const tile = tiles.get(rec.path)
    assert(tile, 'missing destination far tile')
    tile.extra = readFaces(readFileSync(join(dest, rec.path)))
  }
  const changed = new Set<string>()
  for (const [path, tile] of tiles) {
    if (!tile.remove.size && !tile.extra) continue
    const bytes = spliceFaces(tile, tile.remove, tile.extra)
    assert.equal(readFaces(bytes).n, tile.n - tile.remove.size + (tile.extra?.n ?? 0))
    writeFileSync(join(dir, path), bytes)
    Object.assign(tile.rec, { bytes: bytes.length, sha256: sha(bytes) })
    changed.add(path)
  }
  if (realm.packs) for (const [name, paths] of groups) if (paths.some(path => changed.has(path))) {
    const pack = makePack(paths.sort().map((p): [string, Buffer] => [p, readFileSync(join(dir, p))]))
    realm.packs.hashes[name] = sha(pack)
    writeFileSync(join(dir, 'packs', name), pack)
  }
  const bytes = Buffer.from(JSON.stringify(manifest)), pin = sha(bytes)
  writeFileSync(join(dir, 'manifest.json'), bytes)
  renameSync(dir, join(dirname(dir), pin))
  pointer.offline.manifestBytes = pointer.offline.wire = bytes.length
  pointer.manifest = pointer.manifest.replace(pointer.release, pin)
  pointer.release = pin
}
