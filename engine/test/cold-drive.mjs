// Release object demand along a 60 mph drive. Hold an ideal immutable HTTP cache across both passes.
// No GPU, latency, upload stalls, or eviction discounts. Count whole packs including unrequested neighbours.
import { DriveDetail, wantsFarDetail } from '../page/far-stream.ts'
import { boxAway, farVisibility, prefetchAway, sortFarWants } from '../page/far.ts'
import { lookaheadOf } from '../page/bay.ts'
import { lookahead, qualitySpecFor } from '../page/perf-mode.ts'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { bundleHorizon, makePack, streamPacks } from '../sf/stream-packs.mjs'
import { streamGroups, streamPackName } from '../page/stream-packs.ts'

const root = join(import.meta.dirname, '../dist-sf/sf')
const read = file => JSON.parse(readFileSync(file))
const pin = read(join(root, 'current.json'))
const manifest = read(join(root, pin.manifest))
const dir = join(root, dirname(pin.manifest))
const packs = streamPacks(manifest)
const redirects = bundleHorizon(packs, manifest)
const size = path => statSync(join(dir, path + '.br'), { throwIfNoEntry: false })?.size
function wire(path) {
  const stored = size(path)
  if (stored) return stored
  const members = packs.get(path.slice(6))
  if (!members) return statSync(join(dir, path)).size
  const raw = makePack([...members].sort().map(p => [p, readFileSync(join(dir, p))]))
  const file = join(tmpdir(), 'vxpk-' + createHash('sha256').update(raw).digest('hex') + '.br')
  if (!statSync(file, { throwIfNoEntry: false })) {
    const br = brotliCompressSync(raw, { params: {
      [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    } })
    const pending = file + '.' + process.pid
    writeFileSync(pending, br, { flag: 'wx' })
    renameSync(pending, file)
  }
  const br = readFileSync(file)
  assert.ok(brotliDecompressSync(br).equals(raw), path)
  return br.length
}

// Metres in release frame. Approximate 24th & Castro, east on 24th, north, then northeast to the tower.
const route = [[50060, 71585], [51160, 71585], [51160, 69845], [53152, 67346]]
function drive(phone, cache, tilesHeld) {
  const counts = {}, totals = {}, pace = new DriveDetail(), held = new Set()
  const detail = qualitySpecFor(phone ? 'med' : 'high', phone).farDetail
  const focal = (phone ? 1680 : 1080) / (2 * Math.tan(35 * Math.PI / 180))
  function ask(kind, i, j, rec) {
    if (!rec || tilesHeld.has(rec.path)) return
    if (kind === 'bay0') tilesHeld.add(rec.path)
    const group = streamGroups[kind]
    const name = group && streamPackName(kind, i, j, group)
    const path = name ? 'packs/' + (redirects[name] ?? name) : rec.path
    if (cache.has(path)) return
    cache.add(path)
    counts[kind] = (counts[kind] ?? 0) + 1
    totals[kind] = (totals[kind] ?? 0) + wire(path)
  }
  const { setPlanes, inView, coverage } = farVisibility()
  const aspect = phone ? 9 / 19.5 : 16 / 9
  const tilesFar = Object.entries(manifest.far.tiles).map(([key, recs]) => {
    const [i, j] = key.split('_').map(Number), size = manifest.far.size
    return { i, j, key, recs, lo: [i * size, -2000, j * size], hi: [(i + 1) * size, 6000, (j + 1) * size] }
  })
  let metres = 0
  for (let leg = 1; leg < route.length; leg++) {
    const [x0, z0] = route[leg - 1], [x1, z1] = route[leg]
    const length = Math.hypot(x1 - x0, z1 - z0), fx = (x1 - x0) / length, fz = (z1 - z0) / length
    for (let step = 0; step <= Math.ceil(length / 26.8224); step++) {
      const offset = Math.min(length, step * 26.8224)
      const x = x0 + fx * offset, z = z0 + fz * offset
      for (const { level, size, tiles } of manifest.levels) {
        // 8 or 16 sectors of 64 cells, L0 through cell 8 (+96 padding), L1 cell 16.
        // At 500 m handover only the phone needs the next level (cell 32).
        const half = (phone ? 8 : 16) * 64 / 2
        const radius = [half * 8 + 96, half * 16, phone ? half * 32 : 0][level] / 10, side = size / 10
        if (!radius) continue
        for (let i = Math.floor((x - radius) / side); i <= (x + radius) / side; i++)
          for (let j = Math.floor((z - radius) / side); j <= (z + radius) / side; j++)
            ask('bay' + level, i, j, tiles[i + '_' + j])
      }
      const now = (metres + offset) / 26.8224 * 1000
      const wants = []
      const eye = [x * 10, 500, z * 10]
      const view = { eye, forward: [fx, 0, fz], right: [-fz, 0, fx], up: [0, 1, 0], tanHalf: Math.tan(35 * Math.PI / 180) }
      setPlanes(view, aspect)
      const lead = lookahead(fx * 268.224, fz * 268.224, lookaheadOf(phone ? 'phone' : 'desktop'))
      for (const { key, i, j, lo, hi, recs } of tilesFar) {
        const d = boxAway(...eye, lo, hi)
        if (d >= (phone ? 80000 : 160000)) continue
        const seen = inView(...eye, lo, hi) ? coverage(view, aspect, lo, hi) : 0
        if (seen || prefetchAway(d, ...eye, lead.dx, lead.dz, lo, hi) <= (phone ? 7500 : 30000)) ask('far0', i, j, recs[0])
        const maxD2 = Math.max(Math.abs(lo[0] - eye[0]), Math.abs(hi[0] - eye[0])) ** 2
          + Math.max(Math.abs(lo[2] - eye[2]), Math.abs(hi[2] - eye[2])) ** 2
        for (const band of [1, 2]) {
          const rec = recs[band]
          if (!rec || held.has(rec.path)) continue
          if (!wantsFarDetail(band, phone, !phone, seen > 0, d, maxD2, 5000, detail, manifest.far.bands[band - 1] * focal)) continue
          assert.ok(maxD2 >= 4600 ** 2)
          const packUrl = band === 1 ? streamPackName('far1', i, j, streamGroups.far1) : null
          wants.push({ key, band, i, j, d, seen, rec, packUrl, packHot: 0 })
        }
      }
      for (const w of sortFarWants(wants)) {
        const key = w.packUrl ?? w.key
        if (!pace.allowed(w.band, key, now, true)) continue
        pace.start(w.band, key, now)
        ask('far' + w.band, w.i, w.j, w.rec)
        held.add(w.rec.path)
      }
    }
    metres += length
  }
  assert.equal((metres / 1000).toFixed(2), '6.04')
  assert.ok(held.size > 0)
  if (phone) assert.equal(counts.far2 ?? 0, 0)
  if (Object.keys(counts).length) console.log(phone ? 'Phone' : 'Desktop', counts, totals)
  return [Object.values(counts).reduce((a, b) => a + b, 0), Object.values(totals).reduce((a, b) => a + b, 0)]
}
for (const phone of [true, false]) {
  const cache = new Set(), tilesHeld = new Set()
  const [requests, bytes] = drive(phone, cache, tilesHeld)
  console.log(`cold: ${requests} requests, ${bytes} bytes`)
  assert.ok(requests <= (phone ? 75 : 110))
  assert.ok(bytes <= (phone ? 45 : 65) * 1e6)
  assert.deepEqual(drive(phone, cache, tilesHeld), [0, 0])
  console.log('warm: 0 requests, 0 bytes')
}
