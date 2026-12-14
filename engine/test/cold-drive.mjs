// Replay the tile demand of a 60 mph drive through the release readers and service worker in Node.
// No GPU, latency, upload stalls, or eviction discounts. Count whole packs including unrequested neighbours.
import { DriveDetail, drivePackDistance, wantsFarDetail } from '../page/far-stream.ts'
import { boxAway, farVisibility, prefetchAway, sortFarWants } from '../page/far.ts'
import { opfsFixture } from './lib/opfs.mjs'
import { tileStore } from '../page/tile-store.ts'
import { loadSw } from '../../services/deploy/sw-fixture.mjs'
import { decodesBrotli, fetchStored } from '../page/stored.ts'
import { brotliDecoder } from '../page/brotli.ts'
import { BUDGETS, lookaheadOf } from '../page/bay.ts'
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
if (!decodesBrotli) await brotliDecoder(readFileSync(new URL('../page/brotli.wasm', import.meta.url)))
function wire(path) {
  const stored = join(dir, path + '.br')
  if (statSync(stored, { throwIfNoEntry: false })) return readFileSync(stored)
  const members = packs.get(path.slice(6))
  assert.ok(members, `missing release object ${path}`)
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
  return br
}

// Metres in release frame. Approximate 24th & Castro, east on 24th, north, then northeast to the tower.
const route = [[50060, 71585], [51160, 71585], [51160, 69845], [53152, 67346]]
function drive(phone) {
  const trace = new Map(), pace = new DriveDetail(), held = new Set()
  const detail = qualitySpecFor(phone ? 'med' : 'high', phone).farDetail
  const focal = (phone ? 1680 : 1080) / (2 * Math.tan(35 * Math.PI / 180))
  function ask(kind, i, j, rec) {
    if (!rec || trace.has(rec.path)) return
    const group = streamGroups[kind]
    const name = group && streamPackName(kind, i, j, group)
    const path = name ? 'packs/' + (redirects[name] ?? name) : rec.path
    trace.set(rec.path, { path, rec, kind })
  }
  const { setPlanes, inView, coverage } = farVisibility()
  const aspect = phone ? 9 / 19.5 : 16 / 9
  const tilesFar = Object.entries(manifest.far.tiles).map(([key, recs]) => {
    const [i, j] = key.split('_').map(Number), size = manifest.far.size
    return { i, j, key, recs, lo: [i * size, -2000, j * size], hi: [(i + 1) * size, 6000, (j + 1) * size] }
  })
  let metres = 0, samples = 0, detailed = 0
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
      samples++
      let visibleDetail = false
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
          if (!rec) continue
          if (!wantsFarDetail(band, phone, !phone, seen > 0, d, maxD2, 5000, detail, manifest.far.bands[band - 1] * focal)) continue
          if (held.has(rec.path)) {
            if (band === 1 && maxD2 >= 5000 ** 2) visibleDetail = true
            continue
          }
          assert.ok(maxD2 >= 4600 ** 2)
          const packUrl = band === 1 ? streamPackName('far1', i, j, streamGroups.far1) : null
          const driveDistance = drivePackDistance(i, j, streamGroups.far1, manifest.far.size, eye[0], eye[2], fx, fz, 5000)
          wants.push({ key, driveDistance: band === 1 ? driveDistance : undefined, band, i, j, d, seen, rec, packUrl, packHot: 0 })
        }
      }
      if (visibleDetail) detailed++
      pace.turned(fx, fz, now)
      for (const w of sortFarWants(wants)) {
        const key = w.packUrl ?? w.key
        if (!pace.allowed(w.band, key, now, true)) continue
        pace.start(w.band, key, now, fx, fz)
        ask('far' + w.band, w.i, w.j, w.rec)
        held.add(w.rec.path)
      }
    }
    metres += length
  }
  assert.equal((metres / 1000).toFixed(2), '6.04')
  // At least one visible first-detail mesh beyond the handover for most of the drive.
  assert.ok(detailed / samples >= 0.75, `detail available at only ${detailed}/${samples} samples`)
  console.log(`visible detail available at ${detailed}/${samples} samples`)
  assert.equal([...trace.values()].some(item => item.kind === 'far2'), !phone)
  return trace
}

// The network and browser storage are fixtures. Exercise the release readers and the
// content store, including pack hashing and the service worker's stream bypass.
for (const phone of [true, false]) {
  const trace = drive(phone)
  Object.defineProperty(navigator, 'storage', { configurable: true, value: opfsFixture(4 * 1024 ** 3).storage })
  tileStore.root = undefined
  const hashes = new Map()
  for (const { path, rec } of trace.values()) {
    if (!hashes.has(path)) hashes.set(path, path === rec.path ? rec.sha256 :
      createHash('sha256').update(brotliDecompressSync(wire(path))).digest('hex'))
  }
  const budget = phone ? BUDGETS.phone : BUDGETS.desktop
  const base = `https://voxels.world/releases/${pin.release}/`
  let requests = 0, bytes = 0
  const network = async request => {
    assert.ok(request.url.startsWith(base) && request.url.endsWith('.br'), request.url)
    const body = wire(request.url.slice(base.length, -3))
    requests++
    bytes += body.length
    return new Response(body, { headers: { 'content-length': String(body.length) } })
  }
  const sw = loadSw({ fetchImpl: network })
  globalThis.fetch = async (url, init) => {
    const result = await sw.dispatchFetch(url, init)
    assert.equal(result.handled, false)
    return network(new Request(url, init))
  }
  const tilesHeld = new Set()
  for (const warm of [false, true]) {
    // Page and far worker own distinct LRUs. Start both cold on each pass.
    const page = await import(`../page/pack.ts?page=${phone}-${warm}`)
    const worker = await import(`../page/pack.ts?worker=${phone}-${warm}`)
    for (const reader of [page, worker]) reader.setPackBudget(budget.packCache, budget.packBytes)
    requests = bytes = 0
    for (const { path, rec, kind } of trace.values()) {
      if (tilesHeld.has(rec.path)) continue
      const member = path === rec.path
        ? new Uint8Array(await (await fetchStored(base + path, undefined, hashes.get(path))).arrayBuffer())
        : await (kind === 'bay0' ? page : worker).readPackedBytes(base + path, rec.path, undefined, hashes.get(path))
      assert.equal(member?.length, rec.bytes, rec.path)
      assert.equal(createHash('sha256').update(member).digest('hex'), rec.sha256, rec.path)
      if (kind === 'bay0') tilesHeld.add(rec.path)
    }
    await tileStore.settled()
    console.log(phone ? 'Phone' : 'Desktop', warm ? 'warm' : 'cold', requests, 'requests,', bytes, 'bytes')
    if (warm) assert.deepEqual([requests, bytes], [0, 0])
    else {
      assert.ok(requests > 0 && requests <= (phone ? 75 : 110))
      assert.ok(bytes > 0 && bytes <= (phone ? 45 : 65) * 1e6)
    }
  }
}
