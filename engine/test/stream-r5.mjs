// Stream R5 (#1623): a Place kept on the device, a race corridor kept before its countdown, and the update from one
// release to the next, through the real store (tile-store.ts), downloader and planner (offline.ts) and the real readers'
// first step (stored.ts `fetchStored` for terrain, far-fetch.ts `readFar` for the far model, with its pack in front).
// The network is a counted stand-in serving a synthetic release with Brotli copies; OPFS is the in-memory fixture.
//   (a) a release bump that changes 5% of the hashes downloads only those, and prunes the old ones;
//   (b) after the corridor is kept, three laps make no network request; without it they do;
//   (c) the store stays under its caps: kept wire copies are the compressed bytes, cooked tiles are bounded, and
//       neither the cache nor cooked tiles ever evict a kept Place.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { junctionsFor } from '../sf/junctions.mjs'
import { fileURLToPath } from 'node:url'
import { JunctionRouter, readJunctionGraph } from '../page/junction-graph.ts'
import { resetLine } from '../page/features/racing.ts'
import { parseCourses } from '../page/racing/courses.ts'
import { createHash } from 'node:crypto'
import { brotliCompressSync, constants } from 'node:zlib'
import { opfsFixture } from './lib/opfs.mjs'
import { TileStore, tileStore } from '../page/tile-store.ts'
import { OfflinePlace, StorageFullError, streamBusy, planCorridor, planPlace, keepCorridor, splitCountdown, COUNTDOWN_BYTES, trickle, trickleAllowed, CORRIDOR_REACH } from '../page/offline.ts'
import { fetchStored } from '../page/stored.ts'
import { readFar } from '../page/far-fetch.ts'
import { wantsFarDetail, FINEST_BAND } from '../page/far-stream.ts'
import { bindOffline, offlineView, formatBytes } from '../page/offline-ui.ts'

const ORIGIN = 'http://vw.test'
const GiB = 1024 ** 3
const sha = b => createHash('sha256').update(b).digest('hex')
// Compressible like real tiles: a seeded pattern with runs, so Brotli copies are a fraction of the decoded size.
function body(seed, n = 6000) {
  const out = Buffer.alloc(n)
  let x = seed * 2654435761 >>> 0
  for (let i = 0; i < n; i++) { if (i % 64 === 0) x = (x * 1103515245 + 12345) >>> 0; out[i] = (x >>> (i % 24)) & 0x0f }
  return out
}

/** A synthetic release: three terrain levels and a three-band far model over the same ground (cells). */
function makeRelease(changed = new Set(), salt = 1) {
  const files = new Map(), levels = []
  const put = (path, seed) => { const b = body(seed + (changed.has(path) ? salt * 7919 : 0)); files.set(path, b); return { path, bytes: b.length, sha256: sha(b) } }
  const grids = [[2500, 20, 10], [10000, 5, 3], [40000, 2, 1]]
  grids.forEach(([size, nx, nz], level) => {
    const tiles = {}
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) tiles[`${i}_${j}`] = put(`tiles/${level}/${i}_${j}.bay`, level * 1000 + j * 50 + i)
    levels.push({ level, size, gstep: 1, tiles, sea: [] })
  })
  const far = { size: 5000, bands: [4, 1, 0], tiles: {} }
  for (let j = 0; j < 5; j++) for (let i = 0; i < 10; i++) {
    far.tiles[`${i}_${j}`] = [0, 1, 2].map(k => (k < 2 || (i < 4 && j < 2)) ? put(`far/${k}/${i}_${j}.far`, 5000 + k * 100 + j * 10 + i) : null)
  }
  const manifest = { version: 1, frame: 'test', levels, far, names: {}, credits: [] }
  const json = Buffer.from(JSON.stringify(manifest))
  const release = sha(json)
  const sizes = {}
  const br = new Map()
  for (const [path, b] of files) {
    const c = brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
    br.set(path, c)
    sizes[sha(b)] = c.length
  }
  return { manifest, json, release, files, br, wire: { version: 1, sizes } }
}

/** The network: serves one release at a time, counts every tile and far request (both the `.br` and the plain address). */
function network() {
  const net = { current: null, requests: 0, paths: [] }
  net.fetch = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const r = net.current
    if (url.pathname === '/sf/current.json') return Response.json({ version: 1, release: r.release, manifest: `/releases/${r.release}/manifest.json` })
    const m = /^\/releases\/([0-9a-f]{64})\/(.*)$/.exec(url.pathname)
    if (!m || m[1] !== r.release) return new Response(null, { status: 404 })
    const path = m[2]
    if (path === 'manifest.json') return new Response(r.json)
    if (path === 'wire.json') return Response.json(r.wire)
    net.requests++
    net.paths.push(path)
    if (path.endsWith('.br')) { const c = r.br.get(path.slice(0, -3)); return c ? new Response(c) : new Response(null, { status: 404 }) }
    const b = r.files.get(path)
    return b ? new Response(b) : new Response(null, { status: 404 })
  }
  return net
}

const net = network()
globalThis.fetch = net.fetch
const fixture = opfsFixture(64 * GiB)
// The readers (stored.ts, far-fetch.ts) use the page's one store: point it at the fixture.
tileStore.backend = fixture.storage
const place = (store = tileStore) => new OfflinePlace({ id: 'sf', name: 'San Francisco', pointer: new URL('/sf/current.json', ORIGIN) }, { store, fetch: net.fetch, tier: 'desktop' })

test('(a) a release bump with 95% unchanged hashes downloads only the 5% that changed, and prunes the rest', async () => {
  await tileStore.clear()
  const one = makeRelease()
  net.current = one
  const p = place()
  const s0 = await p.refresh()
  assert.equal(s0.state, 'none')
  const objects = planPlace(one.manifest, one.release, new URL(`${ORIGIN}/releases/${one.release}/manifest.json`), 'desktop', one.wire).objects
  assert.equal(s0.plan.exact, true)
  assert.equal(s0.plan.wireBytes, objects.reduce((n, o) => n + one.wire.sizes[o.hash], 0), 'size shown is the exact wire size')
  net.requests = 0
  await p.download()
  assert.equal(p.snapshot.state, 'kept', p.snapshot.message)
  assert.equal(net.requests, objects.length, 'first download fetches every object once')
  assert.ok(net.paths.every(x => x.endsWith('.br')), 'only Brotli copies were asked for')

  // 5% of the release changes (10 of the 200 finest terrain tiles).
  const changed = new Set(Object.values(one.manifest.levels[0].tiles).slice(0, 10).map(r => r.path))
  const two = makeRelease(changed)
  net.current = two
  const s1 = await p.refresh()
  assert.equal(s1.state, 'update')
  const changedWire = [...changed].reduce((n, path) => n + two.br.get(path).length, 0)
  assert.equal(s1.plan.wireBytes, changedWire, 'the update shows only what changed')
  net.requests = 0; net.paths = []
  await p.download()
  assert.equal(p.snapshot.state, 'kept')
  assert.equal(net.requests, changed.size, `update fetched ${net.requests}, expected ${changed.size}`)
  assert.deepEqual(new Set(net.paths.map(x => x.slice(0, -3))), changed)
  const held = await tileStore.held('wire')
  const now = planPlace(two.manifest, two.release, new URL(`${ORIGIN}/releases/${two.release}/manifest.json`), 'desktop', two.wire).objects
  assert.equal(held.size, now.length, 'orphaned hashes were pruned')
  for (const path of changed) assert.ok(!held.has(sha(one.files.get(path))), 'an old hash is gone')

  // An interrupted update keeps the release before it whole and resumes where it stopped.
  const three = makeRelease(changed, 2)
  net.current = three
  await p.refresh()
  let fetched = 0
  const stopping = new OfflinePlace(p.source, { store: tileStore, fetch: net.fetch, tier: 'desktop',
    fetchCopy: async (...a) => { if (++fetched === 4) stopping.pause(); const { fetchWireCopy } = await import('../page/stored.ts'); return fetchWireCopy(...a) } })
  await stopping.download()
  const afterStop = await tileStore.held('wire')
  for (const o of now) assert.ok(afterStop.has(o.hash), 'the kept release is whole after an interrupted update')
  assert.equal((await tileStore.place('sf')).release, two.release)
  net.requests = 0
  await stopping.download()
  assert.equal(stopping.snapshot.state, 'kept')
  assert.ok(net.requests <= changed.size - 3, `resume fetched ${net.requests}`)
})

// Independent oracle for #1661. The old walk visited every square around every sample.
// A sorted hash comparison would miss changed request priority and a different URL for an alias.
function referenceCorridor(manifest, tier, line, part) {
  const seen = new Map()
  const visit = (size, reach, lookup) => {
    const keys = new Set()
    for (let p = 0; p < line.length; p += 2) {
      const x = line[p], z = line[p + 1]
      const dx = (line[p + 2] ?? x) - x, dz = (line[p + 3] ?? z) - z
      const count = Math.max(1, Math.ceil(Math.hypot(dx, dz) / Math.min(size / 2, 2000)))
      for (let k = 0; k < count; k++) {
        const cx = x + dx * k / count, cz = z + dz * k / count
        for (let j = Math.floor((cz - reach) / size); j <= Math.floor((cz + reach) / size); j++)
          for (let i = Math.floor((cx - reach) / size); i <= Math.floor((cx + reach) / size); i++) keys.add(`${i}_${j}`)
      }
    }
    for (const key of keys) {
      const r = lookup(key)
      if (r && !seen.has(r.sha256)) seen.set(r.sha256, r.path)
    }
  }
  if (part !== 'detail') for (const l of manifest.levels) visit(l.size, CORRIDOR_REACH.levels[l.level], key => l.tiles[key])
  const far = manifest.far
  CORRIDOR_REACH.far[tier].forEach((reach, k) => {
    if (far && (part === 'all' || part === (k ? 'detail' : 'core'))) visit(far.size, reach, key => far.tiles[key]?.[k])
  })
  return [...seen]
}

function checkCorridor(manifest, line, base, label) {
  for (const tier of ['phone', 'desktop']) for (const part of ['core', 'detail', 'all']) {
    const { objects } = planCorridor(manifest, 'test', base, tier, line, null, part)
    const expected = referenceCorridor(manifest, tier, line, part)
    assert.deepEqual(objects.map(o => [o.hash, o.url]), expected.map(([hash, path]) => [hash, new URL(path, base).href]),
      `${label} ${tier} ${part} in first-request order`)
  }
}

test('corridor merges disjoint spans, diagonals, exact negative edges, retracing and aliases in first-visit order', () => {
  const tiles = {}
  for (let j = -12; j <= 12; j++) for (let i = -12; i <= 12; i++) {
    const path = `${i}_${j}`
    tiles[path] = { path, bytes: 1, sha256: sha(path) }
  }
  tiles['-6_0'].sha256 = tiles['6_0'].sha256
  const manifest = { levels: [{ level: 0, size: 2500, tiles }] }
  const diagonal = [-15000, 0, -15000, -20000, 15000, -20000, 15000, 0, -15000, 0, 10000, 25000, -15000, 0]
  for (const line of [[], [0, 0], diagonal, [...diagonal, ...diagonal]]) checkCorridor(manifest, line, new URL(ORIGIN), 'loop')
})

test('every SF course keeps the same terrain and far priorities on both tiers', () => {
  const { courses } = parseCourses(JSON.parse(readFileSync(new URL('../sf/races/sf-courses.json', import.meta.url))))
  const pointer = new URL('../dist-sf/sf/current.json', import.meta.url)
  // No private release on CI. Use the game's gate fallback and a complete grid there.
  const grid = prefix => new Proxy({}, { get: (_, key) => {
    const path = prefix + '/' + key
    return { path, sha256: sha(path), bytes: 1 }
  } })
  const bands = [0, 1, 2].map(k => grid('far/' + k))
  let manifest = {
    levels: [2500, 10000, 40000].map((size, level) => ({ size, level, tiles: grid('tiles/' + level) })),
    far: { size: 5000, tiles: new Proxy({}, { get: (_, key) => bands.map(b => b[key]) }) },
  }
  let router = null, base = new URL(ORIGIN)
  if (existsSync(pointer)) {
    base = new URL(JSON.parse(readFileSync(pointer)).manifest, pointer)
    manifest = JSON.parse(readFileSync(base))
    const graph = new URL('../bay/junctions.bin', pointer)
    const bytes = existsSync(graph) ? readFileSync(graph) : junctionsFor(fileURLToPath(new URL('.', base))).bytes
    router = new JunctionRouter(readJunctionGraph(new Uint8Array(bytes)))
  }
  const budget = process.argv.includes('--budget')
  if (budget) assert.ok(router, 'measuring the race budget requires a linked SF build')
  const over = []
  for (const course of courses) {
    const line = resetLine(router, course)
    checkCorridor(manifest, line, base, course.id)
    if (!router) continue
    let metres = 0
    for (let p = 0; p + 3 < line.length; p += 2) metres += Math.hypot(line[p + 2] - line[p], line[p + 3] - line[p + 1]) / 10
    // Older releases have no wire.json. Size each object by the file fetchWireCopy asks for, as the build would.
    const sizes = {}
    const sizeOf = url => (statSync(new URL(url + '.br'), { throwIfNoEntry: false }) ?? statSync(new URL(url))).size
    for (const tier of ['phone', 'desktop']) {
      for (const o of planCorridor(manifest, 'test', base, tier, line, null, 'all').objects) sizes[o.hash] ??= sizeOf(o.url)
      const wire = { version: 1, sizes }
      const prepare = () => {
        const reached = new Map()
        const core = planCorridor(manifest, 'test', base, tier, line, wire, 'core', reached)
        return { core, reached, ...splitCountdown(core, reached) }
      }
      const median = run => {
        const samples = []
        for (let i = -5; i < 21; i++) {
          const start = performance.now()
          run()
          if (i >= 0) samples.push(performance.now() - start)
        }
        return samples.sort((a, b) => a - b)[10].toFixed(3)
      }
      const { core, reached, wait, follow } = prepare()
      const detail = planCorridor(manifest, 'test', base, tier, line, wire, 'detail')
      checkSplit(core, reached, wait, follow, `${course.id} ${tier}`)
      // Everything a car standing on the start can ask for is inside the countdown's wait.
      const waits = new Set(wait.objects.map(o => o.hash))
      const starting = planCorridor(manifest, 'test', base, tier, [line[0], line[1]], wire, 'core')
      assert.deepEqual(starting.objects.filter(o => !waits.has(o.hash)).map(o => o.url), [], `${course.id} ${tier}: the start is waited for`)
      // The bound is the player's (20–40 MB before a race), not the constant the split is made with.
      if (wait.wireBytes > 40_000_000) over.push(`${course.id} ${tier}: ${wait.wireBytes}`)
      if (!budget) continue
      // The link that keeps what follows ahead of a car at 200 km/h: an object is readable once its batch (at most
      // 6 MB, offline.ts) is written, and is needed when the car first brings it within reach.
      let sent = 0, mbit = 0
      for (const o of follow.objects) {
        sent += o.wire
        const seconds = reached.get(o.hash) / 10 / (200 / 3.6)
        mbit = Math.max(mbit, (Math.min(sent + 6 * 1024 * 1024, follow.wireBytes) * 8 / 1e6) / seconds)
      }
      const totals = {}
      for (const o of [...core.objects, ...detail.objects]) {
        const group = new URL(o.url).pathname.split('/').slice(-3, -1).join('/')
        totals[group] = (totals[group] ?? 0) + o.wire
      }
      console.log(course.id, tier, JSON.stringify({
        routeM: Math.round(metres), countdown: wait.wireBytes, follow: follow.wireBytes, detail: detail.wireBytes,
        followFromM: follow.objects.length ? Math.round(reached.get(follow.objects[0].hash) / 10) : null,
        followNeedsMbit: Number(mbit.toFixed(1)), planMs: median(prepare), detailPlanMs: median(() => planCorridor(manifest, 'test', base, tier, line, wire, 'detail')), totals,
      }))
    }
  }
  assert.deepEqual(over, [], 'cold countdown payload exceeds 40 MB')
})

// The split loses nothing, asks for nothing twice, stays inside the budget and follows in the order the car needs.
function checkSplit(core, reached, wait, follow, label, budget = COUNTDOWN_BYTES) {
  const hashes = o => o.map(x => x.hash)
  assert.deepEqual(hashes([...wait.objects, ...follow.objects]).sort(), hashes(core.objects).sort(), `${label}: coverage`)
  assert.equal(new Set(hashes([...wait.objects, ...follow.objects])).size, core.objects.length, `${label}: no duplicates`)
  assert.ok(core.objects.every(o => reached.has(o.hash)), `${label}: every object has a place on the route`)
  assert.equal(wait.wireBytes + follow.wireBytes, core.wireBytes, `${label}: totals`)
  if (!follow.objects.length) return
  const at = o => reached.get(o.hash)
  const start = core.objects.reduce((n, o) => n + (at(o) === 0 ? o.wire : 0), 0)
  assert.ok(wait.wireBytes <= Math.max(budget, start), `${label}: ${wait.wireBytes} inside ${budget}, or the start's own ${start}`)
  assert.ok(wait.wireBytes + follow.objects[0].wire > budget, `${label}: the wait is the longest that fits`)
  assert.ok(follow.objects.every(o => at(o) > 0), `${label}: nothing the start needs follows`)
  const last = wait.objects.reduce((n, o) => Math.max(n, at(o)), 0)
  follow.objects.forEach((o, k) => assert.ok(at(o) >= (k ? at(follow.objects[k - 1]) : last), `${label}: route order at ${k}`))
  const inPlan = core.objects.filter(o => wait.objects.includes(o))
  assert.deepEqual(hashes(wait.objects), hashes(inPlan), `${label}: the wait keeps request priority`)
}

// Every object a lap along `line` asks its readers for, through the real readers, so a miss is a counted request.
async function lapOf(r, base, line) {
  const asked = new Set()
  for (let p = 0; p + 3 < line.length; p += 2) for (let t = 0; t < 1; t += 0.05) {
    const x = line[p] + (line[p + 2] - line[p]) * t, z = line[p + 1] + (line[p + 3] - line[p + 1]) * t
    // Terrain a lap asks for: what the world streams round the eye at each level (corridor reach less a margin).
    for (const l of r.manifest.levels) {
      const reach = CORRIDOR_REACH.levels[l.level] * 0.8
      for (const [key, rec] of Object.entries(l.tiles)) {
        const [i, j] = key.split('_').map(Number)
        const dx = Math.max(i * l.size - x, 0, x - (i + 1) * l.size), dz = Math.max(j * l.size - z, 0, z - (j + 1) * l.size)
        if (Math.hypot(dx, dz) <= reach) asked.add(rec)
      }
    }
    // The far model: the coarse band to the horizon, detail where far-stream.ts would ask for it on a 1080-line desktop picture.
    for (const [key, bands] of Object.entries(r.manifest.far.tiles)) {
      const [i, j] = key.split('_').map(Number)
      const size = r.manifest.far.size
      const dx = Math.max(i * size - x, 0, x - (i + 1) * size), dz = Math.max(j * size - z, 0, z - (j + 1) * size)
      const d = Math.hypot(dx, dz)
      const fx = Math.max(Math.abs(x - i * size), Math.abs(x - (i + 1) * size)), fz = Math.max(Math.abs(z - j * size), Math.abs(z - (j + 1) * size))
      bands.forEach((rec, k) => {
        if (!rec) return
        const want = k === 0 ? d < 160_000 : wantsFarDetail(k, false, true, true, d, fx * fx + fz * fz, 1100, 0.75, [4, 1][k - 1] * 936)
        if (want) asked.add(rec)
      })
    }
  }
  for (const rec of asked) {
    const url = new URL(rec.path, base).href
    if (rec.path.endsWith('.far')) {
      // The real far reader, with its pack in front: a kept tile must be read before the pack is asked for.
      await readFar({ url, hash: rec.sha256, pack: new URL('packs/far.pack', base).href, packHash: 'f'.repeat(64), member: rec.path, size: rec.bytes }, null).catch(() => {})
    } else {
      const answer = await fetchStored(url, {}, rec.sha256)
      assert.ok(answer.ok)
      await answer.arrayBuffer()
    }
  }
  await tileStore.settled()
  return asked.size
}

test('(b) a kept race corridor makes no network request across three laps; without it the laps do', async () => {
  const r = makeRelease()
  net.current = r
  const base = new URL(`${ORIGIN}/releases/${r.release}/manifest.json`)
  // A circuit over the terrain grid (cells).
  const line = [3000, 3000, 40000, 3000, 40000, 20000, 3000, 20000, 3000, 3000]
  const lap = () => lapOf(r, base, line)
  // Without the corridor: the laps ask the network (the first lap at least), so the gate can fail.
  await tileStore.clear()
  net.requests = 0
  await lap()
  assert.ok(net.requests > 0, 'a lap with nothing kept asks the network')

  await tileStore.clear()
  net.requests = 0
  const kept = await keepCorridor(r.manifest, r.release, base, 'desktop', line, { wire: r.wire })
  const detail = await kept.background
  console.log('corridor', { core: kept.plan.objects.length, detail: detail.plan.objects.length, fetched: net.requests })
  assert.equal(net.requests, kept.plan.objects.length + detail.plan.objects.length)
  net.requests = 0; net.paths = []
  let asked = 0
  for (let i = 0; i < 3; i++) asked += await lap()
  assert.ok(asked > 100)
  assert.equal(net.requests, 0, `laps made ${net.requests} requests: ${net.paths.slice(0, 5).join(', ')}`)
})

test('a course over the countdown budget waits for what the car needs first and keeps all of it behind', async () => {
  const r = makeRelease()
  net.current = r
  const base = new URL(`${ORIGIN}/releases/${r.release}/manifest.json`)
  const line = [3000, 3000, 40000, 3000, 40000, 20000, 3000, 20000, 3000, 3000]
  const reached = new Map()
  const core = planCorridor(r.manifest, r.release, base, 'desktop', line, r.wire, 'core', reached)
  const budget = Math.floor(core.wireBytes / 2)
  const { wait, follow } = splitCountdown(core, reached, budget)
  assert.ok(wait.objects.length && follow.objects.length)
  checkSplit(core, reached, wait, follow, 'synthetic', budget)
  // The order along the route: terrain near the start is waited for, the far end of the circuit's finest ground is not.
  const waits = new Set(wait.objects.map(o => o.url))
  assert.ok(waits.has(new URL('tiles/0/1_1.bay', base).href))
  assert.ok(follow.objects.some(o => o.url.includes('/tiles/0/')))
  // A budget below what the start needs still waits for all of the start.
  const least = splitCountdown(core, reached, 1)
  checkSplit(core, reached, least.wait, least.follow, 'synthetic start', 1)
  assert.ok(least.wait.objects.length && least.wait.objects.every(o => reached.get(o.hash) === 0))
  // Under the budget nothing moves, and a release with no wire sizes is never trimmed on a guess.
  assert.equal(splitCountdown(core, reached).wait, core)
  const guessed = planCorridor(r.manifest, r.release, base, 'desktop', line, null, 'core', new Map())
  assert.equal(splitCountdown(guessed, reached, 1).wait, guessed)

  await tileStore.clear()
  net.requests = 0; net.paths = []
  const kept = await keepCorridor(r.manifest, r.release, base, 'desktop', line, { wire: r.wire, countdownBytes: budget })
  assert.equal(net.requests, wait.objects.length, 'the countdown waited for its share only')
  assert.equal(kept.wireBytes, wait.wireBytes)
  const rest = await kept.background
  const detail = planCorridor(r.manifest, r.release, base, 'desktop', line, r.wire, 'detail')
  assert.equal(net.requests, core.objects.length + detail.objects.length, 'each object once')
  assert.equal(new Set(net.paths).size, net.requests)
  assert.deepEqual(net.paths.slice(wait.objects.length, wait.objects.length + 3), follow.objects.slice(0, 3).map(o => new URL(o.url).pathname.split('/').slice(3).join('/') + '.br'), 'terrain the car needs next goes before far detail')
  assert.equal(kept.wireBytes + rest.wireBytes, core.wireBytes + detail.wireBytes)
  net.requests = 0; net.paths = []
  for (let i = 0; i < 3; i++) assert.ok(await lapOf(r, base, line) > 100)
  assert.equal(net.requests, 0, `laps made ${net.requests} requests: ${net.paths.slice(0, 5).join(', ')}`)

  // Ending the race during the background stops it; the countdown's share stays, and the next race fetches the rest only.
  await tileStore.clear()
  net.requests = 0
  const end = new AbortController()
  const raced = await keepCorridor(r.manifest, r.release, base, 'desktop', line, { wire: r.wire, countdownBytes: budget, signal: end.signal, concurrency: 1 })
  end.abort()
  await assert.rejects(raced.background, { name: 'AbortError' })
  assert.equal(net.requests, wait.objects.length, 'nothing is asked for after the race ends')
  const held = await tileStore.held('wire')
  assert.ok(wait.objects.every(o => held.has(o.hash)))
  const again = await keepCorridor(r.manifest, r.release, base, 'desktop', line, { wire: r.wire, countdownBytes: budget })
  assert.equal(again.fetched, 0)
  await again.background
  assert.equal(net.requests, core.objects.length + detail.objects.length)

  // A shared cache too small for both parts says so rather than promising a lap from the device.
  const small = new TileStore(opfsFixture(64 * GiB).storage, core.wireBytes + core.objects.length - 1)
  const tight = await keepCorridor(r.manifest, r.release, base, 'desktop', line, { store: small, wire: r.wire, countdownBytes: budget })
  await assert.rejects(tight.background, StorageFullError)
})

test('cancelling a corridor stops before detail and a second tab resumes only missing hashes under cache pressure', async () => {
  const r = makeRelease()
  net.current = r
  const base = new URL(`${ORIGIN}/releases/${r.release}/manifest.json`)
  const line = [3000, 3000, 40000, 20000]
  const all = planCorridor(r.manifest, r.release, base, 'phone', line, r.wire)
  const capacity = all.wireBytes + all.objects.length // one encoding byte per stored copy
  const { storage } = opfsFixture(64 * GiB)
  const first = new TileStore(storage, capacity), second = new TileStore(storage, capacity)
  const cancel = new AbortController()
  net.paths = []
  await assert.rejects(keepCorridor(r.manifest, r.release, base, 'phone', line, {
    store: first, signal: cancel.signal, concurrency: 1,
    onProgress: p => { if (p.done >= 24) cancel.abort() },
  }), { name: 'AbortError' })
  assert.ok(net.paths.length >= 24 && net.paths.every(path => !path.startsWith('far/1/')))
  // Leave room for a few of the first tab's tiles. The restarted download must repair the evictions.
  assert.ok(await second.put(sha('other'), 'wire', new Blob([new Uint8Array(capacity - 5000)])))
  const held = await first.held('wire')
  const remaining = all.objects.filter(o => !held.has(o.hash))
  assert.ok(remaining.length > all.objects.length - 24 && remaining.length < all.objects.length)
  net.paths = []
  const kept = await keepCorridor(r.manifest, r.release, base, 'phone', line, { store: second, concurrency: 1 })
  const detail = await kept.background
  assert.equal(kept.fetched + detail.fetched, all.objects.length)
  assert.equal(kept.held, 0)
  assert.equal(kept.wireBytes + detail.wireBytes, all.wireBytes)
  assert.equal(net.paths.length, all.objects.length)
  assert.equal(new Set(net.paths).size, all.objects.length, 'each object asked for once during resume')
  assert.deepEqual(new Set((await first.held('wire')).keys()), new Set(all.objects.map(o => o.hash)))

  // If core fits but detail evicts it, never promise a fully cached lap or cycle through the same requests.
  const small = new TileStore(opfsFixture(64 * GiB).storage, capacity - 1)
  net.paths = []
  const partial = await keepCorridor(r.manifest, r.release, base, 'phone', line, { store: small })
  await assert.rejects(partial.background, StorageFullError)
  assert.equal(net.paths.length, all.objects.length)
})

test('(c) the store stays under its caps: compressed wire copies, bounded cooked tiles, kept Places never evicted', async () => {
  await tileStore.clear()
  const r = makeRelease()
  net.current = r
  const store = new TileStore(fixture.storage, 2 * 1024 * 1024, 512 * 1024)
  const p = place(store)
  await p.refresh()
  await p.download()
  assert.equal(p.snapshot.state, 'kept')
  const objects = planPlace(r.manifest, r.release, new URL(`${ORIGIN}/releases/${r.release}/manifest.json`), 'desktop', r.wire).objects
  const decoded = objects.reduce((n, o) => n + o.bytes, 0)
  let u = await store.usage()
  // Every kept copy is the Brotli bytes plus a one-byte flag, never the decoded tile.
  assert.equal(u.offline, objects.reduce((n, o) => n + r.wire.sizes[o.hash] + 1, 0))
  assert.ok(u.offline < decoded / 3, `kept ${formatBytes(u.offline)} for ${formatBytes(decoded)} decoded`)
  // Cooked tiles far past their cap, and cache past the cache's: both stay bounded and the kept Place stays whole.
  const big = n => new Blob([new Uint8Array(n)])
  for (let i = 0; i < 40; i++) await store.put(sha(Buffer.from(`cooked${i}`)), 'bayc2-test', big(64 * 1024))
  for (let i = 0; i < 40; i++) await store.put(sha(Buffer.from(`cache${i}`)), 'wire', big(96 * 1024))
  u = await store.usage()
  assert.ok(u.cooked <= 512 * 1024, `cooked ${u.cooked}`)
  assert.ok(u.cache + u.cooked <= 2 * 1024 * 1024, `cache ${u.cache} + cooked ${u.cooked}`)
  const held = await store.held('wire')
  for (const o of objects) assert.ok(held.has(o.hash), 'the kept Place survives cache pressure')
  // Clearing removes everything.
  await p.clear()
  u = await store.usage()
  assert.equal(u.offline + u.cache + u.cooked, 0)
  assert.equal(p.snapshot.state, 'none')
})

// A Hillcrest race on a GPU fetched level-2 tiles 10 to 13 km off its route while the corridor stopped at 5 km (#1661).
test('the corridor keeps the coarsest terrain out to the horizon', () => {
  const tile = key => ({ path: `tiles/2/${key}.bay`, bytes: 1, sha256: sha(key) })
  const size = 40_000, manifest = { levels: [{ level: 2, size, tiles: { '3_0': tile('3_0'), '4_0': tile('4_0'), '5_0': tile('5_0') } }] }
  // From x = 100 the three tiles start 12, 16 and 20 km away.
  const { objects } = planCorridor(manifest, 'test', new URL(ORIGIN), 'desktop', [100, 100])
  assert.deepEqual(objects.map(o => o.url.split('/').pop()), ['3_0.bay', '4_0.bay'])
})

test('tiers, corridor parts and the trickle policy', () => {
  const r = makeRelease()
  const base = new URL(`${ORIGIN}/releases/${r.release}/manifest.json`)
  const phone = planPlace(r.manifest, r.release, base, 'phone', r.wire), desk = planPlace(r.manifest, r.release, base, 'desktop', r.wire)
  assert.equal(desk.objects.length - phone.objects.length, 8, 'a phone leaves out the finest far band only')
  assert.ok(phone.objects.every(o => !o.url.includes(`/far/${FINEST_BAND}/`)))
  const line = [3000, 3000, 9000, 3000]
  const core = planCorridor(r.manifest, r.release, base, 'desktop', line, r.wire, 'core')
  assert.ok(core.objects.every(o => o.url.includes('/tiles/') || o.url.includes('/far/0/')), 'the countdown waits for terrain and the coarse band only')
  const nav = (connection, touch, standalone) => ({ navigator: { connection, maxTouchPoints: touch ? 5 : 0 }, matchMedia: q => ({ matches: q.includes('pointer') ? touch : standalone }) })
  assert.equal(trickleAllowed(nav({ type: 'wifi' }, false, false)), true, 'desktop on Wi-Fi')
  assert.equal(trickleAllowed(nav({ type: 'wifi', saveData: true }, false, false)), false, 'Save-Data')
  assert.equal(trickleAllowed(nav({ type: 'cellular' }, true, true)), false, 'cellular, even installed')
  assert.equal(trickleAllowed(nav(undefined, true, false)), false, 'a phone tab that does not say its link')
  assert.equal(trickleAllowed(nav(undefined, true, true)), false, 'the installed app with no link info')
  assert.equal(trickleAllowed(nav({ type: 'unknown' }, true, true)), false, 'unknown installed link')
  assert.equal(trickleAllowed(nav(undefined, false, false)), false, 'unknown desktop link')
  assert.equal(trickleAllowed(nav({ type: 'wifi' }, true, true)), true, 'installed app on Wi-Fi')
  assert.equal(trickleAllowed(nav({ type: 'wifi' }, true, false)), false, 'phone tab')
  assert.equal(trickleAllowed(nav({ type: 'wifi', metered: true }, false, false)), false, 'metered Wi-Fi')
  assert.equal(trickleAllowed(nav({ type: 'wifi', effectiveType: '3g' }, false, false)), false, 'a slow link')
  const v = offlineView({ state: 'none', plan: { wireBytes: 712e6, exact: true, objects: 1 }, progress: null, usage: { offline: 0, cache: 0, cooked: 0 }, persisted: null, message: '' }, 'San Francisco')
  assert.equal(v.get, 'Download San Francisco (712 MB)')
})

// Drive the browser's idle callback after the player or connection changes, without a timing race.
async function queuedTrickle(t, p, allowed = () => true) {
  const ready = Promise.withResolvers()
  globalThis.requestIdleCallback = fn => ready.resolve(fn)
  const download = t.mock.method(p, 'download')
  const stop = trickle(p, { delayMs: 0, allowed })
  t.after(() => { stop(); delete globalThis.requestIdleCallback })
  const go = await ready.promise
  return async () => {
    go()
    await Promise.all(download.mock.calls.map(call => call.result))
  }
}

async function interrupted() {
  net.current = makeRelease()
  const store = new TileStore(opfsFixture(64 * GiB).storage)
  const p = place(store)
  await store.keepPlace('sf', { hashes: [], release: net.current.release, tier: 'desktop', complete: false })
  net.requests = 0
  return { store, p }
}

for (const action of ['cancel', 'clear', 'pause']) {
  test(`idle delivery after ${action} cannot restart the download`, { timeout: 5000 }, async t => {
    const { store, p } = await interrupted()
    const deliver = await queuedTrickle(t, p)
    await p[action]()
    await deliver()
    assert.equal(net.requests, 0)
    assert.equal(p.snapshot.state, action === 'pause' ? 'paused' : 'none')
    assert.equal((await store.place('sf'))?.complete, action === 'pause' ? false : undefined)
    if (action === 'pause') {
      await p.download()
      assert.equal(p.snapshot.state, 'kept', 'explicit Resume still works')
    }
  })
}

test('trickle checks the connection again at idle and before the next object', { timeout: 5000 }, async t => {
  const { store, p } = await interrupted()
  let allowed = true
  const deliver = await queuedTrickle(t, p, () => allowed)
  allowed = false
  await deliver()
  assert.equal(net.requests, 0)
  assert.equal(p.snapshot.state, 'paused')

  const next = place(store)
  const resume = await queuedTrickle(t, next, () => net.requests === 0)
  await resume()
  assert.equal(net.requests, 1)
  assert.equal(next.snapshot.state, 'paused')
  assert.equal((await store.held()).size, 1)
  assert.equal(next.snapshot.progress.done, 1, 'paused progress includes the last batch')
  assert.ok(offlineView(next.snapshot, next.name).clear)
})

test('trickle respects a claim dropped in another tab before idle delivery', { timeout: 5000 }, async t => {
  const { store, p } = await interrupted()
  const deliver = await queuedTrickle(t, p)
  await store.dropPlace('sf')
  await deliver()
  assert.equal(net.requests, 0)
  assert.equal(await store.place('sf'), null)
})

test('Settings offers Resume for a phone copy on desktop and keeps the reverse transition offline', async t => {
  net.current = makeRelease()
  const store = new TileStore(opfsFixture(64 * GiB).storage)
  const desktop = place(store)
  const phone = new OfflinePlace(desktop.source, { store, fetch: net.fetch, tier: 'phone' })
  await phone.download()
  const count = phone.snapshot.plan.objects
  net.current.wire = null // without exact sizes, byte estimates can look complete with missing files
  net.requests = 0
  const controls = {}
  const refresh = t.mock.method(desktop, 'refresh'), download = t.mock.method(desktop, 'download')
  const dispose = bindOffline({ querySelector: sel => controls[sel] = {
    setAttribute() {}, addEventListener(type, fn) { this[type] = fn },
  } }, desktop)
  t.after(dispose)
  const s = await refresh.mock.calls[0].result
  assert.equal(s.progress.done, count)
  assert.equal(s.progress.total, count + 8)
  assert.equal(controls['.offline-said'].textContent, `Paused at ${count} of ${count + 8} files`)
  assert.equal(controls['.offline-resume'].hidden, false)
  assert.equal(controls['.offline-cancel'].hidden, false)
  assert.equal(s.state, 'paused')
  controls['.offline-resume'].click()
  await download.mock.calls[0].result
  assert.equal(net.requests, 8)
  assert.equal(desktop.snapshot.state, 'kept')
  assert.match(controls['.offline-said'].textContent, /no connection/)
  assert.equal(controls['.offline-resume'].hidden, true)
  net.requests = 0
  assert.equal((await phone.refresh()).state, 'kept')
  assert.equal(net.requests, 0)
  const disconnected = new OfflinePlace(desktop.source, { store, tier: 'desktop', fetch: async () => { throw new Error('offline') } })
  const cold = await disconnected.refresh()
  assert.equal(cold.plan, null)
  assert.equal(cold.state, 'kept', 'an unreadable pointer does not undo a completed download')
})

for (const staleIndex of [true, false]) test(`a same-release hole fetches only that hash (stale index: ${staleIndex})`, async () => {
  const f = opfsFixture(64 * GiB)
  const store = new TileStore(f.storage)
  net.current = makeRelease()
  const p = place(store)
  await p.download()
  const rec = net.current.manifest.levels[0].tiles['0_0']
  f.files.delete(rec.sha256 + '.wire')
  if (!staleIndex) f.files.delete('index') // the store rebuilds the index from the surviving payloads
  net.requests = 0
  net.paths = []
  const s = await p.refresh()
  assert.equal(s.progress.done, s.progress.total - 1)
  assert.equal(offlineView(s, p.name).resume, true)
  await p.download()
  assert.deepEqual(net.paths, [rec.path + '.br'])
  assert.equal((await p.refresh()).state, 'kept')
})

test('a refresh that read the old claim cannot publish it after a reentrant cancel', async () => {
  const { store, p } = await interrupted()
  const held = store.held.bind(store)
  let once = true
  store.held = async (...args) => {
    if (once) { once = false; await p.cancel() }
    return held(...args)
  }
  await p.refresh()
  assert.equal(p.snapshot.state, 'none')
  assert.equal(p.snapshot.progress, null)
  assert.equal(await store.place('sf'), null)
})

test('a cache hit outside the claim still needs protection before promising offline play', async () => {
  const { store, p } = await interrupted()
  await p.download()
  const record = await store.place('sf')
  await store.remember(record.release, record.hashes)
  await store.keepPlace('sf', { ...record, hashes: record.hashes.slice(1) })
  net.requests = 0
  const s = await p.refresh()
  assert.equal(s.progress.done, s.progress.total)
  assert.equal(offlineView(s, p.name).resume, true)
  await p.download()
  assert.equal(net.requests, 0)
  assert.deepEqual((await store.place('sf')).hashes, record.hashes)
})

test('loss between the final batch and completion cannot be reported as kept', async () => {
  const { store, p } = await interrupted()
  const put = store.putMany.bind(store)
  store.putMany = async (kind, items) => {
    const written = await put(kind, items)
    await store.clear()
    return written
  }
  await p.download()
  assert.equal(p.snapshot.state, 'error')
  assert.ok(!(await store.place('sf'))?.complete)
})

test('cancel during the last usage read wins over the completion notice', async () => {
  const { store, p } = await interrupted()
  const usage = store.usage.bind(store)
  store.usage = async () => {
    if ((await store.place('sf'))?.complete) await p.cancel()
    return usage()
  }
  await p.download()
  assert.equal(p.snapshot.state, 'none')
  assert.equal(await store.place('sf'), null)
})

test('an object arriving after Clear cannot refill the cache', async () => {
  const { store, p } = await interrupted()
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
  const delayed = new OfflinePlace(p.source, { store, fetch: net.fetch, tier: 'desktop', fetchCopy: async () => {
    waiting.resolve()
    await resume.promise
    return { data: new Blob(['late']), wire: 4 }
  } })
  const done = delayed.download()
  await waiting.promise
  await delayed.clear()
  resume.resolve()
  await done
  assert.equal(delayed.snapshot.state, 'none')
  assert.equal((await store.held()).size, 0)
})

// Review findings (#1623, cross-provider review): each fails on the code before its fix.
test('a payload that fails to write is never reported held, and its reservation is released', async () => {
  const f = opfsFixture(64 * GiB)
  const store = new TileStore(f.storage)
  const root = await f.storage.getDirectory()
  const getFileHandle = root.getFileHandle
  // The second payload's write throws something other than a quota error.
  root.getFileHandle = async (name, o) => {
    const h = await getFileHandle(name, o)
    if (name.startsWith('b'.repeat(64))) return { ...h, createWritable: () => ({ write() { throw new DOMException('gone', 'InvalidStateError') }, close() {}, abort: async () => {} }) }
    return h
  }
  const kept = await store.putMany('wire', [{ hash: 'a'.repeat(64), data: new Blob(['x']) }, { hash: 'b'.repeat(64), data: new Blob(['y']) }])
  assert.deepEqual([...kept], ['a'.repeat(64)])
  const held = await store.held('wire')
  assert.ok(held.has('a'.repeat(64)) && !held.has('b'.repeat(64)), 'the failed payload is not held')
  // A reservation a dead tab left behind (pending flag) is never held either.
  const index = JSON.parse(await f.files.get('index').text())
  index.files['c'.repeat(64) + '.wire'] = [10, 1, 1]
  f.files.set('index', new Blob([JSON.stringify(index)]))
  assert.ok(!(await store.held('wire')).has('c'.repeat(64)))
})

test('cancel during the claim never brings the Place back, and a second press starts no second run', async () => {
  await tileStore.clear()
  net.current = makeRelease()
  const p = place()
  await p.refresh()
  let runs = 0
  const fetchCopy = async (...a) => { runs++; const { fetchWireCopy } = await import('../page/stored.ts'); return fetchWireCopy(...a) }
  const q = new OfflinePlace(p.source, { store: tileStore, fetch: net.fetch, tier: 'desktop', fetchCopy })
  const one = q.download(), two = q.download()
  await q.cancel()
  await Promise.all([one, two])
  await tileStore.settled()
  assert.equal(await tileStore.place('sf'), null, 'the cancelled Place stays dropped')
  assert.equal(q.snapshot.state, 'none')
  // Two presses, one run: every object is fetched once.
  const objects = (await q.refresh()).plan.objects
  runs = 0
  await Promise.all([q.download(), q.download()])
  assert.equal(q.snapshot.state, 'kept')
  assert.ok(runs <= objects, `fetched ${runs} for ${objects} objects`)
})

test('the cache gives way to a kept Place when space is short', async () => {
  const f = opfsFixture(4 * 1024 * 1024)
  const store = new TileStore(f.storage)
  // Cache a recent release still lists, so only room (not orphan pruning) can take it.
  const cached = Array.from({ length: 12 }, (_, i) => sha(Buffer.from(`c${i}`)))
  await store.remember(sha(Buffer.from('recent')), cached)
  for (const h of cached) await store.put(h, 'wire', new Blob([new Uint8Array(100_000)]))
  const before = await store.usage()
  assert.ok(before.cache > 1_000_000)
  const hashes = Array.from({ length: 34 }, (_, i) => sha(Buffer.from(`k${i}`)))
  assert.ok(await store.keepPlace('sf', { hashes, release: 'r', complete: false }))
  const kept = await store.putMany('wire', hashes.map(hash => ({ hash, data: new Blob([new Uint8Array(100_000)]) })))
  assert.equal(kept.size, 34, 'all of the kept Place fits once the cache gives way')
  const u = await store.usage()
  assert.ok(u.offline + u.cache <= 4 * 1024 * 1024 * 0.9, `offline ${u.offline} + cache ${u.cache}`)
})

test('another context clearing the store, an unreadable release and a restart right after cancel', async () => {
  // Two stores over one OPFS (a second tab, the far worker): one clears, the other keeps working.
  const f = opfsFixture(64 * GiB)
  let dirGone = false
  const live = await f.storage.getDirectory()
  const storage = { estimate: f.storage.estimate, getDirectory: async () => ({
    getDirectoryHandle: async () => { dirGone = false; return { ...live, getFileHandle: async (n, o) => { if (dirGone) throw new DOMException('', 'NotFoundError'); return live.getFileHandle(n, o) } } },
    removeEntry: async () => { f.files.clear(); dirGone = true },
  }) }
  const a = new TileStore(storage), b = new TileStore(storage)
  assert.ok(await a.put('a'.repeat(64), 'wire', new Blob(['x'])))
  await b.clear()
  assert.ok(await a.put('b'.repeat(64), 'wire', new Blob(['y'])), 'the other store writes after a clear elsewhere')
  assert.ok((await a.held('wire')).has('b'.repeat(64)))

  // A release that cannot be read leaves the section usable, not stuck on Downloading.
  net.current = makeRelease()
  const broken = new OfflinePlace({ id: 'x', name: 'X', pointer: new URL('/nowhere/current.json', ORIGIN) }, { store: tileStore, fetch: async () => new Response('{}'), tier: 'desktop' })
  await broken.download()
  assert.equal(broken.snapshot.state, 'error')

  // Cancel, then download again at once: the first run's late cleanup never drops the second run's claim.
  await tileStore.clear()
  const p = place()
  await p.refresh()
  const first = p.download()
  await p.cancel()
  const second = p.download()
  await Promise.all([first, second])
  assert.equal(p.snapshot.state, 'kept')
  assert.ok((await tileStore.place('sf'))?.complete, 'the second run’s claim stands')
})

// #1647 final review (3e9438330). Each check forces the failing interleaving.
test('place, held and usage see another tab’s replacement directory before any local write', async () => {
  let current = opfsFixture(64 * GiB)
  const storage = { getDirectory: () => current.storage.getDirectory(), estimate: current.storage.estimate }
  const a = new TileStore(storage), b = new TileStore(storage)
  assert.equal(await a.place('sf'), null)
  current = opfsFixture(64 * GiB)
  const item = payload('b', 7)
  await b.keepPlace('sf', { hashes: [item.hash], complete: true })
  await b.putMany('wire', [item])
  assert.equal((await a.place('sf'))?.complete, true)
  assert.equal((await a.held()).get(item.hash), 7)
  assert.equal((await a.usage()).offline, 7)
})

test('a failed final index commit leaves no reported success and the next run repairs it', async () => {
  const f = opfsFixture(64 * GiB), store = new TileStore(f.storage)
  const root = await f.storage.getDirectory(), get = root.getFileHandle
  let writes = 0
  root.getFileHandle = async (name, opts) => {
    if (name === 'index' && opts?.create && ++writes === 2) throw new Error('index commit failed')
    return get(name, opts)
  }
  const item = payload('b', 7)
  assert.equal((await store.putMany('wire', [item])).size, 0)
  assert.equal(f.files.get(item.hash + '.wire').size, 7)
  assert.equal((await new TileStore(f.storage).held()).size, 0)
  assert.equal((await store.usage()).cache, 0)
  assert.ok((await store.putMany('wire', [item])).has(item.hash))
})

test('ordinary and cooked cache writes share the quota left after offline pins', async () => {
  const f = opfsFixture(100), store = new TileStore(f.storage)
  const pin = payload('a', 85)
  await store.keepPlace('sf', { hashes: [pin.hash] })
  await store.putMany('wire', [pin])
  for (const kind of ['wire', 'cooked']) {
    assert.equal((await store.putMany(kind, [payload('b', 6)])).size, 0)
    assert.equal((await store.held()).get(pin.hash), 85)
  }
})

test('an unreadable release leaves Settings usable for a later download', async () => {
  const p = place(new TileStore(opfsFixture(64 * GiB).storage))
  net.current = null
  await p.download()
  assert.equal(p.snapshot.state, 'error')
  assert.match(offlineView(p.snapshot, p.name).said, /connection/)
  net.current = makeRelease()
  await p.download()
  assert.equal(p.snapshot.state, 'kept')
})

test('a cancelled claim returning after a complete restart cannot drop the new claim', async () => {
  const { store, p } = await interrupted()
  const claim = store.keepPlace.bind(store)
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
  store.keepPlace = async (...args) => {
    store.keepPlace = claim
    const ok = await claim(...args)
    waiting.resolve()
    await resume.promise
    return ok
  }
  const first = p.download()
  await waiting.promise
  await p.cancel()
  await p.download()
  resume.resolve()
  await first
  assert.equal(p.snapshot.state, 'kept')
  assert.equal((await store.place('sf'))?.complete, true)
})

test('an insufficient quota estimate stops before fetching any payload', async () => {
  const { store, p } = await interrupted()
  const low = new OfflinePlace(p.source, { store, fetch: net.fetch, tier: 'desktop',
    storage: { estimate: async () => ({ quota: 1024, usage: 0 }) } })
  await low.download()
  assert.equal(net.requests, 0)
  assert.equal(low.snapshot.state, 'error')
  assert.match(low.snapshot.message, /room/)
  assert.equal(low.snapshot.progress.done, 0)
  assert.equal(low.snapshot.usage.offline, 0)
})

test('Settings counts committed batches during download and on a partial quota failure', async () => {
  const { store, p } = await interrupted()
  const put = store.putMany.bind(store)
  let batches = 0, during
  store.putMany = async (kind, items, valid) => {
    if (++batches === 2) {
      during = [p.snapshot.usage.offline, (await store.usage()).offline]
      return put(kind, items.slice(0, 3), valid)
    }
    return put(kind, items, valid)
  }
  await p.download()
  assert.equal(p.snapshot.state, 'error')
  assert.match(p.snapshot.message, /room/)
  assert.equal(during[0], during[1])
  assert.equal(p.snapshot.progress.done, (await store.held()).size)
  assert.equal(p.snapshot.usage.offline, (await store.usage()).offline)
  assert.equal(p.snapshot.progress.wireBytes + p.snapshot.progress.done, p.snapshot.usage.offline)
})

test('the exact-size meter tracks transferred bytes even before native import commits files', () => {
  const progress = { done: 0, total: 2, wireBytes: 75, totalWire: 100, fetched: 0 }
  const status = { ...place().snapshot, state: 'downloading', progress, plan: { exact: true } }
  assert.equal(offlineView(status, 'SF').percent, 75)
  assert.match(offlineView({ ...status, progress: { ...progress, checking: true } }, 'SF').said, /Checking/)
  assert.equal(offlineView({ ...status, plan: { exact: false } }, 'SF').percent, 0)
})

test('one missing tile never reads as the full rounded city size on both sides of the meter', () => {
  const progress = { done: 6019, total: 6020, wireBytes: 817603649, totalWire: 817605303, fetched: 0 }
  const status = { ...place().snapshot, state: 'paused', progress, plan: { exact: true } }
  const view = offlineView(status, 'SF')
  assert.equal(view.percent, 99)
  assert.match(view.said, /2 KB left/)
})

test('Background Fetch transfers wire copies through the real SW to R5, and denial resumes in foreground', async () => {
  const { loadSw } = await import('../../services/deploy/sw-fixture.mjs')
  const sw = loadSw()
  globalThis.caches = sw.caches
  globalThis.location = new URL(ORIGIN)
  const manager = { get: async () => undefined }
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    getRegistration: async () => ({ active: {}, backgroundFetch: manager }),
  } })
  try {
    net.current = makeRelease()
    const store = new TileStore(opfsFixture(64 * GiB).storage)
    const p = place(store)
    await p.refresh()
    let native = 0, sent = 0, options
    manager.fetch = async (id, urls, opts) => {
      native++
      options = opts
      const records = await Promise.all(urls.map(async url => {
        const response = await net.fetch(url)
        sent++
        return { request: new Request(url), responseReady: Promise.resolve(response) }
      }))
      await sw.dispatchLifecycle('backgroundfetchsuccess', { registration: { id, matchAll: async () => records } })
      return { result: 'success', downloaded: opts.downloadTotal }
    }
    net.requests = 0
    streamBusy.high++
    const downloading = p.download()
    await new Promise(resolve => setTimeout(resolve, 60))
    streamBusy.high--
    assert.equal(native, 0, 'no transfer while nearby terrain is in flight')
    await downloading
    assert.equal(native, 1)
    assert.equal(p.snapshot.state, 'kept', p.snapshot.message)
    assert.equal(sent, p.snapshot.plan.objects)
    assert.equal(net.requests, sent, 'the OPFS import made no duplicate requests')
    assert.equal(options.downloadTotal, p.snapshot.plan.wireBytes)
    assert.equal((await store.held('wire')).size, sent)
    assert.deepEqual(await sw.caches.keys(), [])
    await p.clear()
    manager.fetch = async () => { native++; throw new Error('denied') }
    net.requests = 0
    await p.download()
    assert.equal(native, 2)
    assert.equal(p.snapshot.state, 'kept')
    assert.equal(net.requests, sent)

    await p.clear()
    let aborted = false, transfer
    const started = Promise.withResolvers()
    manager.fetch = async id => {
      transfer = { id, downloaded: 0, result: '', abort: async () => {
        aborted = true
        await sw.dispatchLifecycle('backgroundfetchabort', { registration: transfer })
      } }
      started.resolve()
      return transfer
    }
    const run = p.download()
    await started.promise
    p.pause()
    await run
    assert.ok(aborted)
    await p.download({ gentle: true, allowed: () => true })
    assert.equal(p.snapshot.state, 'paused', 'an explicit pause stands for this visit')
    const reopened = place(store)
    await reopened.download({ gentle: true, allowed: () => true })
    assert.equal(reopened.snapshot.state, 'kept', 'a later visit resumes without a stale abort marker')
    await p.cancel()
    await sw.dispatchLifecycle('backgroundfetchabort', { registration: transfer })
    assert.deepEqual(await sw.caches.keys(), [], 'late abort never recreates a cancelled transfer')

    const old = 'vw-place-v1-sf:' + 'f'.repeat(64) + '-desktop'
    const other = old.replace('sf:', 'elsewhere:')
    await sw.caches.open(old)
    await sw.caches.open(other)
    await p.refresh()
    assert.deepEqual(await sw.caches.keys(), [other], 'refresh prunes only superseded transfers of this Place')
  } finally {
    delete navigator.serviceWorker
    delete globalThis.caches
    delete globalThis.location
  }
})

const payload = (letter, size) => ({ hash: letter.repeat(64), data: new Blob([letter.repeat(size)]) })

test('aggregate admission limits wire, cooked, replacement and pinned batches after reopen', async () => {
  const f = opfsFixture(1000)
  const open = () => new TileStore(f.storage, 10, 5)
  const store = open()
  const batch = async (kind, items, expected) => {
    const done = await store.putMany(kind, items)
    assert.deepEqual([...done].sort(), expected.map(x => x.repeat(64)).sort())
    const next = open(), held = await next.held(kind)
    for (const { hash, data } of items) {
      if (!done.has(hash)) continue
      assert.equal(held.get(hash), data.size)
      assert.deepEqual(await next.read(hash, kind), await data.arrayBuffer())
    }
    const u = await next.usage()
    assert.ok(u.cache + u.cooked <= 10 && u.cooked <= 5)
  }
  await batch('wire', ['a','b','c'].map(x => payload(x, 6)), ['a'])
  assert.equal((await open().usage()).cache, 6)
  await batch('wire', [payload('a', 2), payload('b', 4), payload('c', 1)], ['a','b'])
  assert.equal((await open().usage()).cache, 6, 'shrinking repair releases its reservation')
  await batch('wire', [payload('a', 7), payload('b', 5), payload('c', 3)], ['a','c'])
  await batch('cooked', [payload('a', 4), payload('b', 2), payload('c', 1)], ['a','c'])
  await store.keepPlace('sf', { hashes: ['d'.repeat(64)] })
  f.storage.estimate = async () => ({ quota: 100, usage: 70 })
  await batch('wire', [payload('a', 9), payload('d', 15), payload('c', 5)], ['c','d'])
  assert.equal((await open().usage()).offline, 15)
  f.storage.estimate = async () => ({ quota: 100, usage: 90 })
  await batch('wire', [payload('a', 6), payload('b', 6)], [])
  assert.equal((await open().usage()).offline, 15)
})

test('a failed replacement close preserves the previous file, releases the batch and permits repair', async () => {
  const f = opfsFixture(1000)
  const store = new TileStore(f.storage, 10)
  const a = payload('a', 2), b = payload('b', 3)
  await store.putMany('wire', [a,b])
  const dir = await f.storage.getDirectory(), handle = dir.getFileHandle
  dir.getFileHandle = async (name, opts) => {
    const h = await handle(name, opts)
    if (name !== a.hash + '.wire') return h
    return { ...h, createWritable: () => ({ ...h.createWritable(), close() { throw new Error('quota') }, async abort() {} }) }
  }
  const items = [payload('a', 6), payload('b', 4)]
  assert.equal((await store.putMany('wire', items)).size, 0)
  const reopened = new TileStore(f.storage, 10)
  assert.deepEqual(await reopened.held(), new Map([[a.hash, 2], [b.hash, 3]]))
  assert.deepEqual(await reopened.read(a.hash, 'wire'), await a.data.arrayBuffer())
  dir.getFileHandle = handle
  assert.equal((await reopened.putMany('wire', items)).size, 2)
  assert.deepEqual(await new TileStore(f.storage).held(), new Map([[a.hash, 6], [b.hash, 4]]))
})

test('parallel batches reserve against the first writer after close', async () => {
  const f = opfsFixture(1000), open = () => new TileStore(f.storage, 10)
  const a = payload('a', 6), b = payload('b', 4), c = payload('c', 6)
  const dir = await f.storage.getDirectory(), handle = dir.getFileHandle
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
  dir.getFileHandle = async (name, opts) => {
    const h = await handle(name, opts)
    if (name === a.hash + '.wire' && opts?.create) { waiting.resolve(); await resume.promise }
    return h
  }
  const first = open().putMany('wire', [a])
  await waiting.promise
  assert.equal((await open().held()).size, 0)
  const second = open().putMany('wire', [b,c])
  resume.resolve()
  assert.deepEqual(await first, new Set([a.hash]))
  assert.deepEqual(await second, new Set([b.hash, c.hash]))
  assert.deepEqual(await open().held(), new Map([[b.hash, 4], [c.hash, 6]]))
})

for (const remove of ['cancel', 'clear']) for (const write of ['keepPlace', 'putMany']) {
  for (const restart of [false, true]) test(`late ${write} after pause and ${remove}, restart=${restart}`, async () => {
    net.current = makeRelease()
    const f = opfsFixture(64 * GiB), store = new TileStore(f.storage)
    const p = new OfflinePlace(place(store).source, { store, fetch: net.fetch, tier: 'phone' })
    const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
    const commit = store[write].bind(store)
    store[write] = async (...args) => {
      store[write] = commit
      waiting.resolve()
      await resume.promise
      return commit(...args)
    }
    const late = p.download()
    await waiting.promise
    p.pause()
    await p[remove]()
    assert.equal(await store.place('sf'), null)
    if (restart) {
      net.current = makeRelease(new Set(['tiles/0/0_0.bay']))
      await p.refresh()
      await p.download()
    }
    resume.resolve()
    await late
    const reopened = new TileStore(f.storage), record = await reopened.place('sf')
    assert.equal(p.snapshot.state, restart ? 'kept' : 'none')
    if (restart) {
      assert.equal(record?.release, net.current.release)
      assert.equal(record?.complete, true)
      assert.deepEqual(new Set((await reopened.held()).keys()), new Set(record.hashes))
    } else {
      assert.equal(record, null)
      assert.equal((await reopened.held()).size, 0)
    }
  })
}

test('both tiers keep names, traffic, transit, fleet and mesh sidecars by content, with exact sizes', () => {
  const rec = path => ({ path, sha256: sha(path), bytes: 100 })
  const library = folder => ({ index: rec(folder + '/index.json'), objects: { one: rec(folder + '/one.json') } })
  const manifest = { levels: [], names: { one: rec('names/one.json') }, life: library('life'), cars: library('cars') }
  manifest.life.objects.transit = rec('life/transit.json')
  manifest.cars.objects.mesh = rec('cars/hero.hms')
  const objects = [...Object.values(manifest.names), ...[manifest.life, manifest.cars].flatMap(lib => [lib.index, ...Object.values(lib.objects)])]
  const sizes = Object.fromEntries(objects.map(o => [o.sha256, 20]))
  for (const tier of ['phone', 'desktop']) {
    const p = planPlace(manifest, sha('pin'), new URL(ORIGIN), tier, { version: 1, sizes })
    assert.deepEqual(new Set(p.objects.map(o => o.hash)), new Set(Object.keys(sizes)))
    assert.equal(p.wireBytes, 140)
    assert.equal(p.decodedBytes, 700)
    assert.equal(p.exact, true)
  }
})

test('pause can flush a partial batch, but a following removal revokes a late fetch', async () => {
  for (const action of ['pause', 'cancel', 'clear']) {
    net.current = makeRelease()
    const f = opfsFixture(64 * GiB), store = new TileStore(f.storage)
    const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
    const p = new OfflinePlace(place(store).source, { store, fetch: net.fetch, tier: 'phone', fetchCopy: async () => {
      waiting.resolve()
      await resume.promise
      return { data: new Blob(['pending']), wire: 7 }
    } })
    const run = p.download()
    await waiting.promise
    p.pause()
    if (action !== 'pause') await p[action]()
    resume.resolve()
    await run
    const next = new TileStore(f.storage)
    assert.equal(p.snapshot.state, action === 'pause' ? 'paused' : 'none')
    assert.equal((await next.held()).size > 0, action === 'pause')
    assert.equal(!!(await next.place('sf')), action === 'pause')
  }
})

test('a changed survey with the same terrain pin updates only that file and keeps the previous survey until commit', async () => {
  const f = opfsFixture(64 * GiB), store = new TileStore(f.storage)
  const data = new Map(), asked = []
  const manifest = Buffer.from(JSON.stringify({ version: 1, levels: [] }))
  const release = sha(manifest), base = 'releases/' + release + '/manifest.json'
  const asset = (path, text) => {
    const sha256 = sha(text)
    data.set(sha256, text)
    return { path, sha256, bytes: text.length, wire: text.length }
  }
  const before = asset('bay/landmarks.bin', 'landmarks v1')
  const after = asset('bay/landmarks.bin', 'landmarks v2')
  const map = asset('bay/map.bin', 'GPS')
  const wheel = asset('wheels/rim.bin', 'rim')
  const objects = [before, map, wheel]
  const pointer = { version: 1, release, manifest: base, offline: { objects, manifestBytes: manifest.length, wire: manifest.length } }
  const get = async at => at.pathname.endsWith('/current.json') ? Response.json(pointer)
    : at.pathname.endsWith('/manifest.json') ? new Response(manifest) : Response.json({ version: 1, sizes: {} })
  let pause = false
  const p = new OfflinePlace(place(store).source, { store, tier: 'phone', fetch: get, fetchCopy: async (url, hash) => {
    asked.push(new URL(url).pathname)
    if (pause) { p.pause(); throw new Error('offline') }
    const bytes = new Blob([hash === release ? manifest : data.get(hash)])
    return { data: bytes, wire: bytes.size }
  } })
  await p.download()
  assert.equal(p.snapshot.state, 'kept')
  const legacy = await store.place('sf')
  delete legacy.city.buildingRules
  await store.keepPlace('sf', legacy)
  assert.equal((await p.refresh()).state, 'kept', 'an older city record alone is no reason to download an update')
  const files = (await store.place('sf')).city.files
  assert.equal(files['/assets/wheels/rim.bin'], wheel.sha256)
  assert.equal(files['/sf/wheels/rim.bin'], wheel.sha256)
  assert.equal(asked.filter(path => path.endsWith('/rim.bin')).length, 1)
  objects[0] = after
  const update = await p.refresh()
  assert.equal(update.state, 'update')
  assert.equal(update.plan.wireBytes, after.wire)
  pause = true
  await p.download()
  const installed = async () => (await new TileStore(f.storage).place('sf')).city.files['/bay/landmarks.bin']
  assert.equal(await installed(), before.sha256)
  pause = false
  asked.length = 0
  await p.download()
  assert.equal(await installed(), after.sha256)
  assert.deepEqual(asked, ['/bay/landmarks.bin'])
  assert.ok(!(await store.held()).has(before.sha256))
  delete pointer.offline
  await p.refresh()
  await p.download()
  assert.equal(p.snapshot.state, 'error')
  assert.equal(await installed(), after.sha256)
})

test('junction reader follows the page decision, malformed realm JSON never blocks boot, and Request no-cache bypasses OPFS', async () => {
  const { openInstalledCity, installJunctionReader } = await import('../page/offline.ts')
  const prevDoc = globalThis.document, prevLoc = globalThis.location, prevFetch = globalThis.fetch
  const prevFiles = globalThis.__vwInstalledCityFiles, prevUse = globalThis.__vwUseInstalledFiles
  try {
    globalThis.location = new URL(ORIGIN)
    const badTag = { textContent: '{not-json' }
    globalThis.document = { getElementById: id => id === 'realm' ? badTag : null }
    await openInstalledCity()
    assert.equal(globalThis.__vwInstalledCityFiles, null, 'malformed inline realm JSON fails open')

    const wire = Buffer.from('stored-graph')
    const hash = sha(wire)
    await tileStore.clear()
    await tileStore.keepPlace('sf', { hashes: [hash], release: hash, complete: true, pointer: '/bay/current.json',
      city: { manifest: '/bay/manifest.json', files: { '/bay/junctions.bin': hash } } })
    await tileStore.put(hash, 'wire', new Blob([new Uint8Array([0]), wire]))

    const netHits = []
    globalThis.fetch = async (input) => {
      netHits.push(input instanceof Request ? input.url : String(input))
      return new Response('network-graph')
    }
    installJunctionReader()
    // Page declined the installed city -> worker receives null and must stay on network even though OPFS holds 'sf'.
    globalThis.__vwUseInstalledFiles(null)
    assert.equal(await (await globalThis.fetch('/bay/junctions.bin')).text(), 'network-graph')
    assert.equal(netHits.length, 1)

    // Page accepted the installed city -> worker reads from OPFS, except when Request asks for cache: 'no-cache'.
    globalThis.__vwUseInstalledFiles({ '/bay/junctions.bin': hash })
    assert.equal(await (await globalThis.fetch('/bay/junctions.bin')).text(), 'stored-graph')
    assert.equal(netHits.length, 1)
    assert.equal(await (await globalThis.fetch(new Request(new URL('/bay/junctions.bin', ORIGIN), { cache: 'no-cache' }))).text(), 'network-graph')
    assert.equal(netHits.length, 2)
  } finally {
    globalThis.document = prevDoc
    globalThis.location = prevLoc
    globalThis.fetch = prevFetch
    globalThis.__vwInstalledCityFiles = prevFiles
    globalThis.__vwUseInstalledFiles = prevUse
  }
})
