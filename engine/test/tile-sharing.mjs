// Workers and the page can all request the same new tile before the manifest promise resumes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { HOLD, hold, memory, tally, tile } from '../page/bay.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const body = Uint8Array.of(1, 2, 3)
const path = 'tiles/0/1_2.bay'
const makeTile = (seed) => {
  const b = new Uint8Array(128 * 1024)
  for (let i = 0; i < b.length; i += 32) b[i] = (seed * 31 + (i >> 5)) & 255
  return b
}
const makeIncompressibleTile = (seed) => {
  const b = new Uint8Array(128 * 1024)
  let x = (seed * 2654435761) >>> 0 || 1
  for (let i = 0; i < b.length; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    b[i] = x & 255
  }
  return b
}
const extraBodies = new Map()
const level0Tiles = { '1_2': { path, bytes: body.length, sha256: sha(body) } }
const level2Tiles = {}
for (let i = 0; i < 8; i++) {
  const k = `${10 + i}_0`, p = `tiles/0/${k}.bay`, b = makeTile(i + 1)
  extraBodies.set('/' + p, b)
  level0Tiles[k] = { path: p, bytes: b.length, sha256: sha(b) }
}
for (let i = 0; i < 4; i++) {
  const k = `${10 + i}_0`, p = `tiles/2/${k}.bay`, b = makeTile(100 + i)
  extraBodies.set('/' + p, b)
  level2Tiles[k] = { path: p, bytes: b.length, sha256: sha(b) }
}
const burstBodies = new Map()
for (let i = 0; i < 6; i++) {
  const k = `${30 + i}_0`, p = `tiles/0/${k}.bay`, b = i === 0 ? makeIncompressibleTile(7) : makeTile(200 + i)
  burstBodies.set('/' + p, b)
  level0Tiles[k] = { path: p, bytes: b.length, sha256: sha(b) }
}
const manifest = JSON.stringify({
  version: 1, frame: '10n4250', names: {}, credits: [],
  levels: [
    { level: 0, size: 2500, gstep: 10, sea: [], tiles: level0Tiles },
    { level: 1, size: 10000, gstep: 20, sea: [], tiles: {} },
    { level: 2, size: 40000, gstep: 160, sea: [], tiles: level2Tiles },
  ],
})
const pointer = { version: 1, release: sha(manifest), manifest: 'manifest.json' }
let requests = 0, available = false
const extraRequests = new Map()
await hold({
  pointer: 'http://localhost/current.json', heroes: [], squares: null,
  read: async url => {
    const pathname = new URL(url).pathname
    switch (pathname) {
      case '/current.json': return Response.json(pointer)
      case '/manifest.json': return new Response(manifest)
      case '/' + path:
        requests++
        return available ? new Response(body) : new Response(null, { status: 503 })
      default: {
        const b = extraBodies.get(pathname) ?? burstBodies.get(pathname)
        if (!b) throw Error(`Unexpected object ${url}`)
        if (extraBodies.has(pathname)) extraRequests.set(pathname, (extraRequests.get(pathname) ?? 0) + 1)
        return new Response(b)
      }
    }
  },
})

const burst = () => Array.from({ length: 8 }, () => tile(0, '1_2'))
const failed = await Promise.allSettled(burst())
assert(failed.every(result => result.status === 'rejected'))
assert.equal(requests, 1, 'all callers share even a failed transfer')
assert.equal(tally.held, 0, 'a failed transfer retains no bytes')
available = true
const loaded = await Promise.all(burst())
assert(loaded.every(result => result === loaded[0]))
assert.deepEqual(new Uint8Array(loaded[0]), body)
assert.equal(requests, 2, 'a retry fetches one validated copy for all callers')
assert.equal(tally.held, body.byteLength, 'the cache counts the shared tile only once')

// Cold-tier compression under a tight HOLD.bytes budget: 12 compressible 128 KB tiles (1.5 MiB raw)
// stay within a 512 KiB cap and serve repeated + concurrent L2/L0 hits without re-fetching from the host.
HOLD.bytes = 512 << 10
for (let i = 0; i < 4; i++) await tile(2, `${10 + i}_0`)
for (let i = 0; i < 8; i++) await tile(0, `${10 + i}_0`)
const memAfterLoad = await memory()
assert(memAfterLoad.tiles <= HOLD.bytes, `cold demotion keeps held bytes (${memAfterLoad.tiles}) <= HOLD.bytes (${HOLD.bytes})`)
const l2Concurrent = await Promise.all(Array.from({ length: 4 }, () => tile(2, '10_0')))
assert(l2Concurrent.every(buf => buf === l2Concurrent[0]), 'concurrent callers share one cold decompression')
assert.deepEqual(new Uint8Array(l2Concurrent[0]), extraBodies.get('/tiles/2/10_0.bay'), 'cold decompression is lossless')
for (let i = 1; i < 4; i++) {
  const buf = await tile(2, `${10 + i}_0`)
  assert.deepEqual(new Uint8Array(buf), extraBodies.get(`/tiles/2/${10 + i}_0.bay`))
}
for (let i = 0; i < 8; i++) {
  const buf = await tile(0, `${10 + i}_0`)
  assert.deepEqual(new Uint8Array(buf), extraBodies.get(`/tiles/0/${10 + i}_0.bay`))
}
const memAfterRevisit = await memory()
assert(memAfterRevisit.tiles <= HOLD.bytes, `revisited tiles stay within HOLD.bytes (${memAfterRevisit.tiles} <= ${HOLD.bytes})`)
const totalExtraFetches = [...extraRequests.values()].reduce((a, b) => a + b, 0)
assert.equal(totalExtraFetches, 12, `each of the 12 tiles was fetched once (got ${totalExtraFetches})`)

// Concurrent burst + incompressible tile: packDirty/drainPack drains back under HOLD.bytes without stranding.
await Promise.all(Array.from({ length: 6 }, (_, i) => tile(0, `${30 + i}_0`)))
const memAfterBurst = await memory()
assert(memAfterBurst.tiles <= HOLD.bytes, `concurrent burst + incompressible tile drained to ${memAfterBurst.tiles} <= ${HOLD.bytes}`)
console.log('Eight callers shared one failed request and one retry, retaining one copy of the tile; 12 tiles compressed under HOLD.bytes served zero duplicate fetches; concurrent burst drained cleanly')
