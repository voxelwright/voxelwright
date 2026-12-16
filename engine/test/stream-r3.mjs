import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { RoadGraphStreamPredictor, corridorWeight } from '../page/road-stream.ts'
import { parseMap } from '../page/nav-data.ts'
import { opfsFixture } from './lib/opfs.mjs'
import { TileStore } from '../page/tile-store.ts'
import { columnAskRank } from '../page/world.ts'

const input = { x: 10, z: 0, vx: 67, vz: 0, lookX: 1, lookZ: 0, steer: 0, yawRate: 0, brake: 0, handbrake: false }
// Straight through node 1. The south alley returns to node 2, the north fork dead-ends.
const map = {
  nodes: new Float32Array([0,0, 65,0, 125,0, 450,0, 65,60, 65,-125]),
  edgeA: [0], edgeB: [1], edgeName: [0], names: ['Main'],
  roadGrid: { cell: 500, gx0: 0, gz0: 0, nx: 1, nz: 1, off: [0,1], list: [0] },
  adjOff: [0,1,5,8,9,11,12], adjTo: [1, 0,2,4,5, 1,3,4, 2, 1,2, 1],
}
test('250–400 m primary, side streets, steering, camera, yaw, braking and roadblock escape', () => {
  const p = new RoadGraphStreamPredictor()
  const weight = (changes, x, z) => corridorWeight(p.predict(map, { ...input, ...changes }), x, z, 1)
  assert.equal(weight({}, 405, 0), 1)
  assert.equal(weight({}, 430, 0), 0)
  assert.equal(weight({}, 65, -95), 0.6)
  for (const intent of [{ steer: -1 }, { lookZ: -1 }, { yawRate: -2 }, { handbrake: true }, { brake: 1 }, { roadblocks: [95, 1] }]) {
    assert.equal(weight(intent, 65, -95), 0.75)
  }
  assert.equal(weight({ brake: 1 }, 400, 0), 0)
  assert.equal(weight({ brake: 1, line: new Float64Array([0, 0, 4500, 0]) }, 400, 0), 0)
  assert.equal(weight({ roadblocks: [-10, 0] }, 65, -95), 0.6)
})
test('scripted rejoin and spline around a hairpin, with no map fallback', () => {
  const p = new RoadGraphStreamPredictor()
  const line = new Float64Array([0,0, 3000,0, 3000,1000, 0,1000])
  const hint = p.predict(map, { ...input, line })
  assert.equal(corridorWeight(hint, 65, 50, 1), 0.75)
  assert.equal(corridorWeight(hint, 65, -50, 1), 0.6)
  assert.equal(corridorWeight(hint, 175, 100, 1), 1)
  assert.equal(corridorWeight(p.predict(null, input), 320, 0, 1), 1)
})
test('closed course wraps past the finish, braking recentres away from junctions', () => {
  const p = new RoadGraphStreamPredictor()
  const line = new Float64Array([0,0, 2000,0, 2000,2000, 0,2000, 0,0])
  const h = p.predict(null, { ...input, line, x: 0, z: 50 })
  assert.equal(corridorWeight(h, 100, 0, 1), 1)
  const key = h.signature
  assert.equal(p.predict(null, { ...input, line, x: 0, z: 49.99 }).signature, key)
  assert.equal(p.predict(null, { ...input, brake: 1 }).braking, true)
})
test('rear skirt and telegraphed fork outrank unexposed interiors, edits still win', () => {
  const rank = opts => columnAskRank({ far: 5, levelIndex: 0, farFrom: 4, movingFast: true, ...opts })
  assert.ok(rank({ corridor: 0.75 }) < rank({ corridor: 0.6 }))
  assert.ok(rank({ skirt: true }) < rank({ interior: true }))
  assert.ok(rank({ stale: true }) < rank({ corridor: 1 }))
})
test('predictor on the packaged SF graph', t => {
  const file = new URL('../dist-sf/bay/map.bin', import.meta.url)
  if (!existsSync(file)) return t.skip('requires SF build')
  const data = parseMap(readFileSync(file).buffer)
  const p = new RoadGraphStreamPredictor(), drive = { ...input, vx: 11, vz: 66 }
  let branches = 0
  const run = n => {
    for (let i = 0; i < n; i++) {
      drive.x = 52008 + i % 350 * 0.18; drive.z = 67056 + i % 350
      const h = p.predict(data, drive)
      if (h.end > 6) branches++
    }
  }
  run(2000)
  const start = performance.now()
  run(10000)
  const mean = (performance.now() - start) / 10000
  console.log('SF prediction mean', mean, 'ms')
  assert.ok(branches > 10000)
  assert.ok(mean < 0.05)
})

// A quota smaller than two records, denied access and interrupted closes are
// deterministic here. The browser check exercises the real filesystem and Wasm cook.
const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), d = 'd'.repeat(64)
const blob = n => new Blob([new Uint8Array(n)])
test('quota, separate cook recipes, recency and orphan removal across restarts', async () => {
  const { storage } = opfsFixture()
  const store = new TileStore(storage)
  await store.remember(a, [a], true)
  await store.put(a, 'wire', blob(120))
  await store.put(b, 'wire', blob(120))
  await new Promise(r => setTimeout(r, 5))
  assert.equal((await store.read(a, 'wire')).byteLength, 120)
  await store.put(c, 'bayc2', blob(120))
  assert.equal(await store.read(b, 'wire'), null)
  assert.equal(await store.read(c, 'bayc3'), null)
  await store.put(b, 'wire', blob(351))
  assert.equal(await store.read(b, 'wire'), null)
  const next = new TileStore(storage)
  await next.remember(c, [c])
  await new Promise(r => setTimeout(r, 5))
  await next.remember(d, [d])
  assert.ok(await next.read(c, 'bayc2'))
  await next.remember(b, [b])
  assert.equal(await next.read(c, 'bayc2'), null)
  assert.ok(await next.read(a, 'wire'))
})
test('damaged metadata is rebuilt before another quota reservation', async () => {
  const { files, storage } = opfsFixture()
  const store = new TileStore(storage)
  await store.put(a, 'wire', blob(250))
  files.set('index', new Blob(['{']))
  files.set('places', new Blob(['{']))
  await store.put(b, 'wire', blob(150))
  assert.equal(await store.read(a, 'wire'), null)
  assert.ok(await store.read(b, 'wire'))
  await store.remember(c, [c])
  assert.equal(await store.read(b, 'wire'), null)
})
test('OPFS unavailable and denied both return misses without breaking delivery', async () => {
  for (const storage of [{}, { getDirectory: async () => { throw new Error('denied') } }]) {
    const store = new TileStore(storage)
    await store.put(a, 'wire', blob(100))
    assert.equal(await store.read(a, 'wire'), null)
  }
})

test('live World maintains >= 40 m L0 reach across box shifts at 150 mph', async () => {
  const { simulateStream } = await import('./stream-sim.mjs')
  const predictor = new RoadGraphStreamPredictor()
  const run = await simulateStream({ speed: 150 * 0.44704, fps: 60, seconds: 5, makeMs: [8],
    hintAt: (x,z,hx,hz) => predictor.predict(null, { ...input, x:x/10, z:z/10, vx:hx*67, vz:hz*67 }),
  })
  console.log('minimum L0 reach', run.ahead[0].minM, 'm; wasted', run.wastedPct, '%')
  assert.ok(run.ahead[0].minM >= 40)
  assert.ok(run.wastedPct < 5)
})

test('small phone boxes keep their forward bias when the predictor is active', async () => {
  const { simulateStream } = await import('./stream-sim.mjs')
  const predictor = new RoadGraphStreamPredictor()
  const options = { speed: 67, fps: 60, seconds: 4, grid: [8, 8, 8], workers: 2, makeMs: [4] }
  const base = await simulateStream(options)
  const predicted = await simulateStream({ ...options,
    hintAt: (x, z, hx, hz) => predictor.predict(null, { ...input, x: x / 10, z: z / 10, vx: hx * 67, vz: hz * 67 }),
  })
  for (const level of [0, 1]) {
    const before = base.ahead[level].p50M, after = predicted.ahead[level].p50M
    assert.ok(after >= before, `L${level} median reach fell from ${before} to ${after} m`)
  }
})
