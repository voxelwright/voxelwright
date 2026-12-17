// Replace the surveyed skyline in a private, uncompressed release. FAR1
// stores the survey id in fewer bits on roofs than on vertical faces.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { packFaces, readFaces } from '../../sf/far/codec.mjs'
import { bundleHorizon, makePack, streamPacks } from '../../sf/stream-packs.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8'))

// Keep complete runs at all seven detail cutoffs. Each cutoff is a count
// relative to the old start. A prefix sum remaps them without reordering.
export function spliceFaces({ head, words, n }, remove, extra) {
  const prefix = new Uint32Array(n + 1)
  const out = new Uint32Array(5 * (n - remove.size + (extra?.n ?? 0)))
  for (let i = 0; i < n; i++) {
    const keep = !remove.has(i)
    if (keep) out.set(words.subarray(i * 5, i * 5 + 5), prefix[i] * 5)
    prefix[i + 1] = prefix[i] + Number(keep)
  }
  function remap(range) {
    const { start, count, lods } = range
    range.start = prefix[start]
    range.count = prefix[start + count] - range.start
    if (lods) range.lods = lods.map(c => prefix[start + c] - range.start)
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

function select(tiles, { plan, lot }) {
  const rows = new Map()
  for (const [a, b, z] of plan) {
    if (!rows.has(z)) rows.set(z, [])
    rows.get(z).push([a, b])
  }
  const votes = new Map(), faces = []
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
  assert(count * 2 > [...votes.values()].reduce((a, b) => a + b, 0), 'ambiguous or missing FAR1 building')
  let removed = 0
  for (const f of faces) if (f.id === id) {
    assert(!f.tile.remove.has(f.i), 'two lots claim the same far building')
    f.tile.remove.add(f.i)
    removed++
  }
  console.log('FAR1 survey', id, 'removed', removed)
}

export function skyline(out, realm, pointer, lots, pavement) {
  const sf = join(out, 'dist/sf'), dir = dirname(join(sf, pointer.manifest))
  const manifest = json(join(dir, 'manifest.json')), { far } = manifest
  const groups = streamPacks(manifest)
  bundleHorizon(groups, manifest)
  const src = join(out, 'hero-src'), dest = join(out, 'hero-far'), list = join(out, 'list.json')
  writeFileSync(list, JSON.stringify(realm.bay.heroes.slice(-lots.length)))
  const run = (name, ...args) => execFileSync(process.execPath, [join(import.meta.dirname, '../../sf/far', name), ...args], { stdio: 'inherit' })
  run('heroes.mjs', '--out', src, '--list', list, '--bundle', join(out, 'landmarks.bin'))
  run('pack.mjs', '--heroes', src, '--squares', join(out, 'empty'), '--place', join(out, 'empty'), '--out', dest)
  const additions = json(join(dest, 'far.json'))
  assert.equal(additions.size, far.size)
  assert.deepEqual(additions.lods, far.lods)
  const tiles = new Map()
  for (const solid of lots) {
    const [a, b, c, d] = solid.lot, near = []
    for (let x = Math.floor((a - 80) / far.size); x <= Math.floor((c + 80) / far.size); x++) {
      for (let z = Math.floor((b - 80) / far.size); z <= Math.floor((d + 80) / far.size); z++) {
        const key = x + '_' + z
        assert(!far.landing?.tiles[key], 'landing cut needs its own rebuild')
        for (const rec of far.tiles[key] ?? []) if (rec) {
          if (!tiles.has(rec.path)) tiles.set(rec.path, { ...readFaces(readFileSync(join(dir, rec.path))), rec, remove: new Set() })
          near.push(tiles.get(rec.path))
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
  const changed = new Set()
  if (pavement) for (const file of readdirSync(pavement)) {
    assert(/^-?\d+_-?\d+\.bay$/.test(file))
    const rec = manifest.levels[0].tiles[file.slice(0, -4)]
    const bytes = readFileSync(join(pavement, file))
    assert.equal(bytes.length, rec.bytes)
    const sha256 = sha(bytes)
    if (rec.sha256 === sha256) continue
    writeFileSync(join(dir, rec.path), bytes)
    rec.sha256 = sha256
    changed.add(rec.path)
  }
  for (const [path, tile] of tiles) {
    if (!tile.remove.size && !tile.extra) continue
    const bytes = spliceFaces(tile, tile.remove, tile.extra)
    assert.equal(readFaces(bytes).n, tile.n - tile.remove.size + (tile.extra?.n ?? 0))
    writeFileSync(join(dir, path), bytes)
    Object.assign(tile.rec, { bytes: bytes.length, sha256: sha(bytes) })
    changed.add(path)
  }
  if (realm.packs) for (const [name, paths] of groups) if (paths.some(path => changed.has(path))) {
    const pack = makePack(paths.sort().map(p => [p, readFileSync(join(dir, p))]))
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
