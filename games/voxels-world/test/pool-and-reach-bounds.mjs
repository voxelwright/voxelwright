// Regression checks for #543 (phone GPU sector pool fragmentation/exhaustion) and
// #544 (unbounded World.reach / tidy abort at rowWords > 160_000 / worker & make_sector WASM edit growth).
//
//   node games/voxels-world/test/pool-and-reach-bounds.mjs
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { BUDGETS } from '../../../engine/page/bay.ts'
import { DisplayHits, ball, boxes, clusterBoxes, fineRows, replayEdits, rows, splitWideRemovals, stream, streamForColumn } from '../../../engine/page/edits.ts'
import { read as readSolver } from '../../../engine/page/told.ts'
import { planTidy } from '../../../engine/page/tidy.ts'
import { sortFaces } from '../../../engine/page/pieces.ts'
import { releaseBuffer, retireCoreEdits, wasmView, writeCoreEdits } from '../../../engine/page/wasm.ts'

const failures = []
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  ok   ${name}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${name}: ${msg}`)
    failures.push(`${name}: ${msg}`)
  }
}

const treeWords = (n) => {
  const a = new Uint32Array(n)
  a[2] = 0x0300_0000
  return a
}

async function withMockWorld(opts, fn) {
  const origWorker = globalThis.Worker
  const origGPUBuf = globalThis.GPUBufferUsage
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04 }
  const workers = []
  class MockWorker {
    onmessage = null
    onerror = null
    sent = []
    terminated = false
    constructor() { workers.push(this) }
    postMessage(msg) {
      if (msg?.tiles) { msg.tiles.close?.(); return }
      this.sent.push(msg)
    }
    terminate() { this.terminated = true }
  }
  globalThis.Worker = MockWorker
  const writes = []
  const poolBuf = { label: 'trees' }, topBuf = { label: 'boxes' }
  const device = {
    createBuffer(desc) { return desc.label === 'trees' ? poolBuf : topBuf },
    queue: {
      writeBuffer(buf, offset, data, dataOffset, size) {
        writes.push({ buf: buf.label, offset, size: size ?? data.length })
      },
    },
  }
  const { World } = await import(`../../../engine/page/world.ts?prb=${Date.now()}_${Math.random()}`)
  const world = new World(device, {
    grid: opts.grid ?? [8, 8, 8],
    levels: opts.levels ?? 2,
    poolWords: opts.poolWords ?? 65_536,
    workers: opts.workers ?? 1,
    maxEditsBytes: opts.maxEditsBytes,
    surveyedWalls: opts.surveyedWalls,
    bricks: opts.bricks,
    merge: opts.merge ?? (() => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] })),
  })
  try {
    await fn({ world, workers, writes })
  } finally {
    for (const w of workers) w.terminate()
    globalThis.Worker = origWorker
    globalThis.GPUBufferUsage = origGPUBuf
  }
}

async function loadCore() {
  const bytes = readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(bytes, {})
  return instance.exports
}

const makeCoreMerge = (core) => (edits, lod, x0, x1, z0, z1) => {
  const words = stream(edits)
  const room = core.edits_room(words.length)
  wasmView(Int32Array, core.memory, room, words.length).set(words)
  const n = core.merge_rows(lod, x0, x1, z0, z1)
  const merged = wasmView(Int32Array, core.memory, core.merged_words(), n).slice()
  let y0 = 0, y1 = 0
  for (let i = 2; i < n; i += 5) {
    y0 = i === 2 ? merged[4] : Math.min(y0, merged[i + 2])
    y1 = i === 2 ? merged[4] + 1 : Math.max(y1, merged[i + 2] + 1)
  }
  return { words: merged, box: [x0, y0, z0, x1, y1, z1] }
}

const makeRunsEdit = (x0, y0, z0, runCount, kind = 8) => {
  const data = new Int32Array(runCount * 5)
  let maxX = x0 + 1, maxY = y0 + 1, maxZ = z0 + 1
  for (let i = 0; i < runCount; i++) {
    const y = y0 + (i % 16)
    const z = z0 + ((i >> 4) % 16)
    const rx0 = x0 + ((i >> 8) % 32)
    const rx1 = rx0 + 2
    data[i * 5] = rx0
    data[i * 5 + 1] = rx1
    data[i * 5 + 2] = y
    data[i * 5 + 3] = z
    data[i * 5 + 4] = kind
    if (rx1 > maxX) maxX = rx1
    if (y + 1 > maxY) maxY = y + 1
    if (z + 1 > maxZ) maxZ = z + 1
  }
  return rows(data, [x0, y0, z0, maxX, maxY, maxZ])
}

// ── 1. #543: Phone sector pool budget headroom ───────────────────────────────────────────────────
await check('#543a: BUDGETS.phone.pool provides headroom above 42.6 MB dense SF peak (>= 64 MB)', () => {
  assert.ok(BUDGETS.phone.pool >= 64, `expected BUDGETS.phone.pool >= 64 MB, got ${BUDGETS.phone.pool}`)
  assert.ok(BUDGETS.phone.pool <= BUDGETS.tablet.pool && BUDGETS.tablet.pool < BUDGETS.desktop.pool,
    `monotonic tier budgets: phone=${BUDGETS.phone.pool} tablet=${BUDGETS.tablet.pool} desktop=${BUDGETS.desktop.pool}`)
})

// ── 2. #543: Best-fit Pool resists fragmentation that exhausts first-fit ─────────────────────────
await check('#543b: Pool best-fit avoids splintering large free runs under small/medium/large churn', async () => {
  await withMockWorld({ poolWords: 64 + 1024, levels: 1, grid: [4, 4, 4] }, async ({ world }) => {
    const pool = world.pool
    // Create a 512-word hole early in the pool and a 128-word hole later in the pool.
    // First-fit carves a 128-word request out of the 512-word hole (leaving 384), then fails a 512-word request;
    // best-fit places the 128-word request in the 128-word hole and preserves the 512-word hole intact.
    const a = pool.take(512)
    const b = pool.take(128)
    const c = pool.take(128)
    const d = pool.take(256)
    assert.ok(a >= 64 && b >= 64 && c >= 64 && d >= 64, 'initial layout fits')
    pool.give(a, 512) // early 512-word free run
    pool.give(c, 128) // later 128-word free run
    const small = pool.take(128)
    assert.ok(small >= 64, '128-word request fits')
    const large = pool.take(512)
    assert.ok(large >= 64, `512-word request must still fit without fragmentation (got ${large})`)
  })
})

// ── 2b. #708: a resting world's pool is cut to what it holds and grows back ───────────────────
await check('#708: Pool.end and resize keep what is held, cut or grow the free end, refuse to cut below it', async () => {
  await withMockWorld({ poolWords: 64 + 1024, levels: 1, grid: [4, 4, 4] }, async ({ world }) => {
    const pool = world.pool
    const a = pool.take(256), b = pool.take(128)
    assert.equal(pool.end(), 64 + 384)
    pool.give(a, 256) // a hole below what is held: the end stays
    assert.equal(pool.end(), 64 + 384)
    pool.resize(64 + 384)
    assert.equal(pool.capacity, 384)
    assert.equal(pool.freeWords(), 256)
    assert.equal(pool.take(512), -1, 'nothing past the cut end')
    assert.throws(() => pool.resize(64 + 320), /cannot keep/)
    pool.resize(64 + 2048)
    assert.equal(pool.largestFree(), 2048 - 384)
    assert.ok(pool.take(1024) >= 64 + 384, 'the grown end is taken')
    pool.give(b, 128)
    assert.ok(pool.take(384) === 64, 'the hole joins with its neighbour after a resize')
  })
})

// ── 3. #543: World.take reuses slot's own range safely on full pool (topBuffer written first) ────
await check('#543c: World.take reuses stale slot own pool range after flushing topBuffer when pool is full', async () => {
  // Pool capacity = 512 words. Fill 2 slots of 256 words each (100% full), then rebuild slot 0 with a new 256-word tree.
  await withMockWorld({ poolWords: 64 + 512, levels: 1, grid: [4, 4, 4] }, async ({ world, workers, writes }) => {
    world.update([0, 0, 0])
    const w = workers[0]
    const ask1 = w.sent[0], ask2 = w.sent[1]
    assert.ok(ask1 && ask2, 'two columns asked')
    const s1 = new Uint32Array(ask1.y1 - ask1.y0 + 1); s1[0] = 256
    w.onmessage({ data: { id: ask1.id, level: ask1.level, sx: ask1.sx, sz: ask1.sz, y0: ask1.y0, sizes: s1, words: treeWords(256), ms: 1, refused: 0 } })
    const s2 = new Uint32Array(ask2.y1 - ask2.y0 + 1); s2[0] = 256
    w.onmessage({ data: { id: ask2.id, level: ask2.level, sx: ask2.sx, sz: ask2.sz, y0: ask2.y0, sizes: s2, words: treeWords(256), ms: 1, refused: 0 } })
    world.flush()
    assert.equal(world.pool.used, 512, 'pool 100% full')
    assert.equal(world.stats.full, 0)

    // Edit slot 1 so it becomes STALE and rebuilds with a 256-word tree while pool has 0 free words.
    const slot = world.levels[0].slot(ask1.sx, ask1.y0, ask1.sz)
    const oldOffset = world.levels[0].at[slot]
    world.edit(ball(ask1.sx * 64 + 8, ask1.y0 * 64 + 8, ask1.sz * 64 + 8, 2, 8))
    world.update([0, 0, 0])
    const rebuild = w.sent.filter((m) => m.level === 0 && m.sx === ask1.sx && m.sz === ask1.sz).at(-1)
    assert.ok(rebuild && rebuild.id !== ask1.id, 'edited column re-sent')

    writes.length = 0
    const before = world.uploadBytes
    const s1New = new Uint32Array(rebuild.y1 - rebuild.y0 + 1); s1New[0] = 256
    w.onmessage({ data: { id: rebuild.id, level: rebuild.level, sx: rebuild.sx, sz: rebuild.sz, y0: rebuild.y0, sizes: s1New, words: treeWords(256), ms: 1, refused: 0 } })
    world.flush()

    assert.equal(world.stats.full, 0, `rebuilding slot in full pool must reuse own range without pool_exhausted (full=${world.stats.full})`)
    assert.equal(world.levels[0].state[slot], 3, 'rebuilt slot is READY')
    assert.equal(world.uploadBytes - before, writes.reduce((sum, w) => sum + w.size * 4, 0),
      'upload telemetry must include the tree and both pointer flushes')
    assert.equal(world.editBytes, world.done().reduce((sum, e) => sum + e.words.byteLength, 0))
    // Verify GPU safety: topBuffer ('boxes') was written BEFORE poolBuffer ('trees') overwrote oldOffset.
    const firstBoxesIdx = writes.findIndex((wr) => wr.buf === 'boxes')
    const overwriteTreesIdx = writes.findIndex((wr) => wr.buf === 'trees' && wr.offset === oldOffset * 4)
    assert.ok(firstBoxesIdx >= 0 && overwriteTreesIdx > firstBoxesIdx,
      `topBuffer write (idx ${firstBoxesIdx}) must precede poolBuffer reuse write (idx ${overwriteTreesIdx})`)
  })
})

// ── 4. #543: World.take evicts outer-rim sectors to coalesce fragmented pool without thrashing ───
await check('#543d: World.take evicts lower-priority outer-rim sectors to coalesce fragmented runs and avoids thrash', async () => {
  // 2 levels, 4x4x4 grid. Pool capacity = 1024 words.
  // Fill level 0 outer-rim sectors so pool is fragmented with free runs < 384 words, then deliver an inner center sector of 384 words.
  await withMockWorld({ poolWords: 64 + 1024, levels: 2, grid: [4, 4, 4], workers: 4 }, async ({ world, workers, writes }) => {
    world.update([0, 0, 0])
    // Drain all sent asks from workers and pick level-0 outer rim columns vs center column.
    const allAsks = () => workers.flatMap((w) => w.sent.map((m) => ({ w, m })))
    // Answer level-0 outer rim columns (sx === o[0] || sx === o[0]+3 || sz === o[2] || sz === o[2]+3) with 256-word trees
    // until pool has 4 x 256 = 1024 words used, then free 1 alternating slot? Even simpler: fill 3 rim slots of 256 words (768 used, 256 free),
    // leaving only 256 free, then answer a center (inner) column with a 384-word tree!
    const l0 = world.levels[0]
    const o = l0.origin, g = l0.grid
    const isRim = (sx, sz) => sx === o[0] || sx === o[0] + g[0] - 1 || sz === o[2] || sz === o[2] + g[2] - 1
    let rimFilled = 0
    const filledRimCols = []
    let innerAsk = null
    // Step asks until we have both 3 rim asks and 1 inner ask at level 0.
    for (let round = 0; round < 40 && (rimFilled < 3 || !innerAsk); round++) {
      for (const { w, m } of allAsks()) {
        if (m._done) continue
        m._done = true
        if (m.level === 0 && isRim(m.sx, m.sz) && rimFilled < 3) {
          const sizes = new Uint32Array(m.y1 - m.y0 + 1)
          sizes[0] = 256 // y0 is also on y-rim
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(256), ms: 1, refused: 0 } })
          filledRimCols.push({ sx: m.sx, sy: m.y0, sz: m.sz })
          rimFilled++
        } else if (m.level === 0 && !isRim(m.sx, m.sz) && !innerAsk) {
          innerAsk = { w, m }
        } else {
          // Empty air for other asks so workers keep draining asks.
          const sizes = new Uint32Array(m.y1 - m.y0 + 1)
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: new Uint32Array(0), ms: 1, refused: 0 } })
        }
      }
      world.update([0, 0, 0])
    }
    world.flush()
    assert.equal(rimFilled, 3, 'filled 3 outer-rim sectors (768/1024 words used)')
    assert.ok(innerAsk, 'captured inner center column ask')
    assert.equal(world.pool.used, 768)

    // Deliver a 384-word tree for the inner center sector (sy = o[1] + 1, inner shell).
    // Only 256 words are free; must evict 1 outer-rim sector (256 words) to make 512 >= 384!
    const { w, m } = innerAsk
    const sizes = new Uint32Array(m.y1 - m.y0 + 1)
    const innerSyIdx = Math.min(1, sizes.length - 1)
    sizes[innerSyIdx] = 384
    writes.length = 0
    w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(384), ms: 1, refused: 0 } })
    world.flush()

    const innerSlot = l0.slot(m.sx, m.y0 + innerSyIdx, m.sz)
    assert.equal(world.stats.full, 0, `inner sector must fit via outer-rim eviction with stats.full=0 (got ${world.stats.full})`)
    assert.equal(l0.state[innerSlot], 3, 'inner sector is READY')
    assert.ok(l0.at[innerSlot] >= 64, 'inner sector allocated in pool')
    const firstBoxesWrite = writes.findIndex((wr) => wr.buf === 'boxes')
    const innerTreesWrite = writes.findIndex((wr) => wr.buf === 'trees' && wr.offset === l0.at[innerSlot] * 4)
    assert.ok(firstBoxesWrite >= 0 && innerTreesWrite > firstBoxesWrite,
      `topBuffer write (${firstBoxesWrite}) must precede poolBuffer write into evicted space (${innerTreesWrite})`)
    const evictedCols = filledRimCols.filter((c) => l0.state[l0.slot(c.sx, c.sy, c.sz)] === 0)
    assert.ok(evictedCols.length >= 1, `at least 1 filled outer-rim sector was evicted (evicted=${evictedCols.length})`)
    // Trigger an unrelated deferred free (e.g. from a STALE_FLYING slot replacing its old tree on the same frame)
    // and assert evicted rim columns STAY held off rather than being woken by drainFreed() and thrashing (#543).
    const remainingRim = filledRimCols.find((c) => l0.state[l0.slot(c.sx, c.sy, c.sz)] === 3)
    assert.ok(remainingRim, 'at least 1 rim sector still resident')
    world.edit(ball(remainingRim.sx * 64 + 8, remainingRim.sy * 64 + 8, remainingRim.sz * 64 + 8, 1, 8))
    const sentBefore = workers.reduce((n, wk) => n + wk.sent.length, 0)
    world.update([0, 0, 0])
    const staleAsk = workers.flatMap((wk) => wk.sent).slice(sentBefore).find((a) => a.level === 0 && a.sx === remainingRim.sx && a.sz === remainingRim.sz)
    if (staleAsk) {
      const wk = workers.find((x) => x.sent.includes(staleAsk))
      wk.onmessage({ data: { id: staleAsk.id, level: 0, sx: staleAsk.sx, sz: staleAsk.sz, y0: staleAsk.y0, sizes: new Uint32Array(staleAsk.y1 - staleAsk.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
      world.flush()
    }
    world.update([0, 0, 0])
    const newlySent = workers.flatMap((wk) => wk.sent).slice(sentBefore)
    const evictedRimResent = newlySent.filter((a) => a.level === 0 && evictedCols.some((c) => c.sx === a.sx && c.sz === a.sz))
    assert.equal(evictedRimResent.length, 0, `evicted rim columns must stay held off even after same-frame deferred frees (re-sent=${evictedRimResent.length})`)
  })
})

// ── 4b. #543: Cross-level priority guard (coarser level never evicts finer level) ────────────────
await check('#543e: World.evictFor never evicts a finer level on behalf of a coarser level', async () => {
  await withMockWorld({ poolWords: 64 + 512, levels: 3, grid: [4, 4, 4], workers: 4 }, async ({ world, workers }) => {
    world.update([0, 0, 0])
    const l0 = world.levels[0]
    const o0 = l0.origin, g0 = l0.grid
    const isRim0 = (sx, sz) => sx === o0[0] || sx === o0[0] + g0[0] - 1 || sz === o0[2] || sz === o0[2] + g0[2] - 1
    let l0Filled = 0
    let l1CenterAsk = null
    for (let round = 0; round < 60 && (l0Filled < 2 || !l1CenterAsk); round++) {
      for (const w of workers) {
        for (const m of w.sent) {
          if (m._done) continue
          m._done = true
          if (m.level === 0 && isRim0(m.sx, m.sz) && l0Filled < 2) {
            const sizes = new Uint32Array(m.y1 - m.y0 + 1); sizes[0] = 256
            w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(256), ms: 1, refused: 0 } })
            l0Filled++
          } else if (m.level === 1 && !l1CenterAsk && m.sx === world.levels[1].origin[0] + 1 && m.sz === world.levels[1].origin[2] + 1) {
            l1CenterAsk = { w, m }
          } else {
            w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
          }
        }
      }
      world.update([0, 0, 0])
    }
    world.flush()
    assert.equal(l0Filled, 2, 'level 0 holds 512/512 pool words')
    assert.ok(l1CenterAsk, 'captured level 1 center ask')
    const { w, m } = l1CenterAsk
    const sizes = new Uint32Array(m.y1 - m.y0 + 1); sizes[1] = 256
    w.onmessage({ data: { id: m.id, level: 1, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(256), ms: 1, refused: 0 } })
    world.flush()
    assert.equal(world.stats.full, 1, 'coarser level 1 must fail allocation instead of evicting finer level 0')
    assert.equal(world.stats.boxes[0].words, 512, 'level 0 resident trees remain completely untouched')
  })
})

// ── 4c. #543: Normalized shell distance on non-cubic [16, 8, 16] desktop grid ────────────────────
await check('#543f: World.evictFor on [16, 8, 16] grid never lets a Y-rim sector evict a non-rim inner sector', async () => {
  await withMockWorld({ poolWords: 64 + 512, levels: 2, grid: [16, 8, 16], workers: 4 }, async ({ world, workers }) => {
    world.update([0, 0, 0])
    const l0 = world.levels[0]
    const o = l0.origin
    // Pick an inner non-rim column at dx = +5.5 (x = o[0] + 13, z = o[2] + 8 -> |dx|=5.5 < 7.5, non-rim!)
    // and a center column at (o[0] + 8, o[2] + 8) whose y0 = o[1] is a Y-rim sector (|dy|=3.5 = hy, rim!).
    const innerSx = o[0] + 13, innerSz = o[2] + 8
    const centerSx = o[0] + 8, centerSz = o[2] + 8
    let innerFilled = false
    let centerAsk = null
    for (let round = 0; round < 120 && (!innerFilled || !centerAsk); round++) {
      for (const w of workers) {
        for (const m of w.sent) {
          if (m._done) continue
          m._done = true
          if (m.level === 0 && m.sx === innerSx && m.sz === innerSz && !innerFilled) {
            const sizes = new Uint32Array(m.y1 - m.y0 + 1)
            sizes[3] = 512 // y = o[1] + 3 is inner (not Y-rim), filling 100% of the pool
            w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(512), ms: 1, refused: 0 } })
            innerFilled = true
          } else if (m.level === 0 && m.sx === centerSx && m.sz === centerSz && !centerAsk) {
            centerAsk = { w, m }
          } else {
            w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
          }
        }
      }
      world.update([0, 0, 0])
    }
    world.flush()
    assert.ok(innerFilled && centerAsk, 'filled non-rim inner sector and captured center column ask')
    // Deliver a 256-word tree at y = o[1] (Y-rim!) in the center column: must NOT evict the non-rim inner sector!
    const { w, m } = centerAsk
    const sizes = new Uint32Array(m.y1 - m.y0 + 1)
    sizes[0] = 256 // y = o[1] is Y-rim (dist === 1.0)
    w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(256), ms: 1, refused: 0 } })
    world.flush()
    const innerSlot = l0.slot(innerSx, o[1] + 3, innerSz)
    assert.equal(l0.state[innerSlot], 3, 'non-rim inner sector must NOT be evicted by a Y-rim sector')
    assert.equal(world.stats.full, 1, 'Y-rim sector must fail cleanly instead of evicting non-rim inner sector')
  })
})

// ── 5. #544: World.tidy never aborts at rowWords > 160_000 and keeps reach bounded ───────────────
await check('#544a: World.tidy compacts interleaved Ball+Runs past 160_000 rowWords instead of aborting forever', async () => {
  const core = await loadCore()
  const merge = makeCoreMerge(core)
  await withMockWorld({ poolWords: 65_536, levels: 7, grid: [4, 4, 4], workers: 1, merge }, async ({ world, workers }) => {
    world.update([0, 0, 0])
    const w = workers[0]
    // Drain initial asks so level-6 column (0, 0) is READY.
    for (let i = 0; i < 300 && w.sent.length; i++) {
      const m = w.sent.shift()
      w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
      world.update([0, 0, 0])
    }

    // Push 40 interleaved Ball + 1000-run (= 5002 words) edits targeting the SAME coarse level-6 column (0, 0):
    // 40 * 5002 = 200,080 rowWords > 160,000 old abort threshold! All runs overlap the same 32x16x16 region,
    // so proper compaction collapses them down to ~256 runs (~1,300 words) instead of letting reach explode to 200k+ words.
    for (let i = 0; i < 40; i++) {
      world.edit(ball(10 + (i % 4), 10, 10, 2, 8))
      world.edit(makeRunsEdit(20, 4, 20, 1000, 8 + (i % 3)))
    }
    w.sent.length = 0
    world.update([0, 0, 0])

    // Find the level-6 ask sent to the worker (drain until level 6 is sent).
    let l6Ask = null
    for (let step = 0; step < 300 && !l6Ask; step++) {
      while (w.sent.length) {
        const m = w.sent.shift()
        if (m.level === 6 && m.sx === 0 && m.sz === 0) l6Ask = m
        w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
      }
      world.update([0, 0, 0])
    }
    assert.ok(l6Ask, 'level-6 column ask was sent')
    // On origin/main, tidy() aborts at rowWords > 160_000 and streams all ~200,320 words uncompacted!
    assert.ok(l6Ask.edits.length < 30_000,
      `compacted level-6 column ask must stay bounded (< 30,000 words), got ${l6Ask.edits.length} words`)
  })

  // Non-overlapping large edits must compact in strictly O(N) linear bounded <= 160k chunks and NEVER re-merge
  // a 100k tier when a tiny 100-word edit arrives (reviewer Blocker #3 regression).
  const mergeCallRowWords = []
  const countingMerge = (edits, lod, x0, x1, z0, z1) => {
    let rw = 0
    for (const e of edits) if (e.words[0] === 1 || e.words[0] === 2) rw += e.words.length
    mergeCallRowWords.push(rw)
    const merged = new Int32Array(rw)
    merged[0] = 2
    merged[1] = Math.max(1, Math.floor((rw - 2) / 5))
    return { words: merged, box: [x0, 0, z0, x1, 32, z1] }
  }
  await withMockWorld({ poolWords: 65_536, levels: 1, grid: [4, 4, 4], workers: 1, merge: countingMerge }, async ({ world, workers }) => {
    world.update([0, 0, 0])
    const w = workers[0]
    for (let i = 0; i < 60 && w.sent.length; i++) {
      const m = w.sent.shift()
      w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
      world.update([0, 0, 0])
    }
    // 10 non-overlapping 40k-word edits interleaved with Balls = 400k total rowWords.
    for (let i = 0; i < 10; i++) {
      world.edit(ball(8, 8, 8, 1, 8))
      const big = new Int32Array(40_002); big[0] = 1; big[1] = 8_000
      world.edit({ words: big, box: [0, 0, 0, 64, 32, 64] })
    }
    mergeCallRowWords.length = 0
    world.update([0, 0, 0])
    const maxCall = Math.max(0, ...mergeCallRowWords)
    const sumCall = mergeCallRowWords.reduce((a, b) => a + b, 0)
    assert.ok(maxCall <= 160_008, `every merge() call must respect 160k cap (got max=${maxCall}, calls=${JSON.stringify(mergeCallRowWords)})`)
    assert.ok(sumCall <= 440_000, `backlog compaction must stay O(N) linear, not O(N^2) (sum=${sumCall}, calls=${JSON.stringify(mergeCallRowWords)})`)

    // Now add a single tiny 102-word edit after the compacted large tiers: must trigger ZERO re-merges!
    while (w.sent.length) {
      const m = w.sent.shift()
      w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
    }
    mergeCallRowWords.length = 0
    world.edit(ball(10, 10, 10, 1, 8))
    const tiny = new Int32Array(102); tiny[0] = 1; tiny[1] = 20
    world.edit({ words: tiny, box: [0, 0, 0, 64, 32, 64] })
    world.update([0, 0, 0])
    assert.equal(mergeCallRowWords.length, 0, `a tiny arriving edit must NOT re-merge large existing tiers (calls=${JSON.stringify(mergeCallRowWords)})`)
  })

  // Near-160k head guard: M(155_000) + 4 small overlapping interleaved edits (4 x 1_500 = 6_000, total 161_000)
  // must merge ONLY the 4 small edits (~6_000 words) and NEVER re-merge the 155_000-word head in final cleanup.
  const nearHeadCalls = []
  const collapsingTailMerge = (edits, lod, x0, x1, z0, z1) => {
    let rw = 0
    for (const e of edits) if (e.words[0] === 1 || e.words[0] === 2) rw += e.words.length
    nearHeadCalls.push(rw)
    // Collapse overlapping small edits to 1_502 words (simulating overlapping rubble).
    const outLen = Math.min(rw, 1_502)
    const merged = new Int32Array(outLen)
    merged[0] = 2
    merged[1] = Math.max(1, Math.floor((outLen - 2) / 5))
    return { words: merged, box: [x0, 0, z0, x1, 32, z1] }
  }
  await withMockWorld({ poolWords: 65_536, levels: 1, grid: [4, 4, 4], workers: 1, merge: collapsingTailMerge }, async ({ world, workers }) => {
    world.update([0, 0, 0])
    const w = workers[0]
    for (let i = 0; i < 60 && w.sent.length; i++) {
      const m = w.sent.shift()
      w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
      world.update([0, 0, 0])
    }
    const head = new Int32Array(155_002); head[0] = 2; head[1] = 31_000
    world.edit({ words: head, box: [0, 0, 0, 64, 32, 64] })
    for (let i = 0; i < 4; i++) {
      world.edit(ball(8, 8, 8, 1, 8))
      const small = new Int32Array(1_502); small[0] = 1; small[1] = 300
      world.edit({ words: small, box: [0, 0, 0, 64, 32, 64] })
    }
    nearHeadCalls.length = 0
    world.update([0, 0, 0])
    assert.deepEqual(nearHeadCalls, [6_008],
      `near-160k head (155k) must NOT be re-merged when 4 small interleaved edits collapse to 1.5k (calls=${JSON.stringify(nearHeadCalls)})`)
  })
})

// ── 6. #544: World.reach evicts out-of-box columns on box shift and reconstructs lazily on return ─
await check('#544b: World.reach evicts out-of-box column caches on drive-away and restores edits on return', async () => {
  const core = await loadCore()
  const merge = makeCoreMerge(core)
  await withMockWorld({ poolWords: 65_536, levels: 3, grid: [4, 4, 4], workers: 1, merge }, async ({ world, workers }) => {
    const drain = () => {
      const w = workers[0]
      for (let i = 0; i < 120 && w.sent.length; i++) {
        const m = w.sent.shift()
        w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
        world.update(eye)
      }
    }
    let eye = [32, 32, 32]
    world.update(eye)
    drain()

    // Drive east across 12 level-0 boxes (3072+ cells), depositing 10 runs edits at each stop so tidy() runs.
    const firstEdit = ball(32, 32, 32, 4, 0)
    world.edit(firstEdit)
    for (let stop = 0; stop < 12; stop++) {
      const cx = stop * 512 + 32
      eye = [cx, 32, 32]
      world.update(eye)
      for (let j = 0; j < 10; j++) {
        world.edit(makeRunsEdit(cx, 10, 20, 40, 8))
      }
      world.update(eye)
      drain()
    }

    // Count non-null cached Edit[] arrays still held in world.reach[0]: must be bounded to the current box (+1 margin),
    // NOT all 12 visited stops!
    const reach0 = world.reach[0]
    let liveArrays = 0
    for (const v of reach0.values()) if (v !== null) liveArrays++
    assert.ok(liveArrays <= 6, `out-of-box columns in reach[0] must be evicted (liveArrays=${liveArrays}, totalKeys=${reach0.size})`)

    // Now return to the very first stop (32, 32, 32): reaching(0, 0) AND send() must lazily restore firstEdit!
    eye = [32, 32, 32]
    world.update(eye)
    const restored = world.reaching(0, 0)
    assert.ok(restored.length >= 1 && restored[0] === firstEdit,
      `returning to first column must reconstruct original blast edit (restored=${restored.length})`)
    // Also verify negative sector coordinates (sx < 0, sz < 0) evict cleanly AND include edits added while evicted (null).
    const negEdit1 = ball(-300, 10, -240, 2, 8) // sx = -5, sz = -4
    const negEdit2 = ball(-298, 12, -238, 2, 9) // arrives while (-5, -4) is evicted (null)
    eye = [-300, 32, -240]
    world.update(eye)
    world.edit(negEdit1)
    world.update(eye)
    drain()
    eye = [6000, 32, 32]
    world.update(eye)
    world.edit(negEdit2)
    const negRestored = world.reaching(-5, -4)
    assert.ok(negRestored.includes(negEdit1) && negRestored.includes(negEdit2),
      `negative-coord column must preserve edits before and during eviction (got ${negRestored.length})`)
  })
})

// ── 7. #544: worker.ts skips edits_room on untouched span and clears edits_room(0) after ask ─────
await check('#544c: worker.ts clears edits_room(0) after column ask and skips edits copy when y0..y1 untouched', async () => {
  const probe = `
    import { readFileSync } from 'node:fs'
    const wasmBytes = readFileSync('./page/core.wasm')
    const posted = []
    const editsCalls = []
    let failNext = false
    const origInstantiate = WebAssembly.instantiateStreaming
    WebAssembly.instantiateStreaming = async (resp, imports) => {
      const r = await resp
      const buf = await r.arrayBuffer()
      const res = await WebAssembly.instantiate(buf, imports)
      const origExports = res.instance.exports
      const wrappedExports = {
        ...origExports,
        edits_room: (n) => {
          editsCalls.push(n)
          if (failNext && n === 0) throw new Error('secondary RefCell borrow trap')
          return origExports.edits_room(n)
        },
        make_sector: (...args) => {
          if (failNext) throw new Error('primary make_sector trap')
          return origExports.make_sector(...args)
        },
      }
      return { module: res.module, instance: { exports: wrappedExports } }
    }
    globalThis.self = { onmessage: null, addEventListener() {}, postMessage(m) { posted.push(m) } }
    globalThis.location = new URL('http://localhost/page/worker.ts')
    globalThis.fetch = async () => new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
    await import('./page/worker.ts')
    // Ask 1: edit at y=[0..16), column y0=0..y1=2 (touched) -> must load edits, then clear edits_room(0).
    const editWords = new Int32Array([0, 10, 10, 10, 3, 8])
    await globalThis.self.onmessage({ data: { id: 1, level: 0, sx: 0, sz: 0, y0: 0, y1: 2, edits: editWords, heights: new Int32Array([0, 16]) } })
    const afterTouched = [...editsCalls]
    editsCalls.length = 0
    // Ask 2: edit at y=[500..520), column y0=0..y1=2 (untouched!) -> must NOT copy editWords into edits_room.
    const bigEdits = new Int32Array(20_000)
    bigEdits[0] = 1
    await globalThis.self.onmessage({ data: { id: 2, level: 0, sx: 0, sz: 0, y0: 0, y1: 2, edits: bigEdits, heights: new Int32Array([500, 520]) } })
    const afterUntouched = [...editsCalls]
    // Ask 3: make_sector throws while finally edits_room(0) ALSO throws -> must report primary error, not secondary trap.
    failNext = true
    await globalThis.self.onmessage({ data: { id: 3, level: 0, sx: 0, sz: 0, y0: 0, y1: 2, edits: new Int32Array([0, 10, 10, 10, 3, 8]), heights: new Int32Array([0, 16]) } })
    console.log(JSON.stringify({ afterTouched, afterUntouched, posted: posted.length, errs: posted.slice(0, 2).filter((p) => p.failed).map((p) => p.failed), trapErr: posted[2]?.failed ?? '' }))
    process.exit(0)
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('../../../engine/', import.meta.url),
    encoding: 'utf8',
    timeout: 20_000,
  })
  const res = JSON.parse(out.trim().split('\n').at(-1))
  assert.deepEqual(res.errs, [], `worker must not fail: ${JSON.stringify(res.errs)}`)
  assert.equal(res.posted, 3, 'worker answered all three asks')
  assert.deepEqual(res.afterTouched, [6, 0],
    `touched ask must load edits (6) then release via edits_room(0), got ${JSON.stringify(res.afterTouched)}`)
  assert.ok(!res.afterUntouched.includes(20_000),
    `untouched y-span must NOT copy 20,000 edit words into WASM edits_room, got ${JSON.stringify(res.afterUntouched)}`)
  assert.ok(res.trapErr.includes('primary make_sector trap'),
    `finally edits_room(0) trap must not mask primary make_sector error (got: ${res.trapErr})`)
})

// ── 8. #544: make_sector & edits_room(0) do not ratchet WASM linear memory on repeated large edits ─
await check('#544d: core.wasm make_sector streams edits without duplicating Vec<Edit> and edits_room(0) reclaims scratch', async () => {
  const core = await loadCore()
  // Build a large column edit stream (~120,000 words = 24,000 runs across y=0..256, ~480 KB).
  const runs = []
  for (let i = 0; i < 24_000; i++) {
    const y = i % 256
    const z = (i >> 8) % 64
    const x0 = ((i >> 14) % 32) * 2
    runs.push(x0, x0 + 1, y, z, 8)
  }
  const streamWords = new Int32Array(2 + runs.length)
  streamWords[0] = 1
  streamWords[1] = 24_000
  streamWords.set(runs, 2)

  // Warm up once, then measure WASM bytes & core_mem_stat(2) over 20 columns of 8 sectors each.
  const runColumn = () => {
    const ptr = core.edits_room(streamWords.length)
    wasmView(Int32Array, core.memory, ptr, streamWords.length).set(streamWords)
    for (let sy = 0; sy < 8; sy++) core.make_sector(0, sy, 0, 1)
    core.edits_room(0)
  }
  runColumn()
  const wasmAfterWarmup = core.memory.buffer.byteLength
  const scratchAfterZero = core.core_mem_stat(2)
  for (let rep = 0; rep < 20; rep++) runColumn()
  const wasmAfter20 = core.memory.buffer.byteLength
  const scratchEnd = core.core_mem_stat(2)

  assert.equal(wasmAfter20, wasmAfterWarmup,
    `WASM linear memory must stay flat across repeated columns (warmup=${wasmAfterWarmup}, after20=${wasmAfter20})`)
  assert.ok(scratchAfterZero <= 256 * 1024 && scratchEnd <= 256 * 1024,
    `edits_room(0) must shrink edit scratch (afterWarmup=${scratchAfterZero}, end=${scratchEnd})`)
})

// ── 9. #544e: World enforces maxEditsBytes (monotonic done().length, Ball/Boxes/nearby preserved, swap([]) boxes intact) and owned maxReachBytes LRU ──
await check('#544e: World enforces maxEditsBytes, swap([]) tombstone boxes, and owned maxReachBytes LRU', async () => {
  await withMockWorld({ levels: 5, grid: [4, 4, 4], workers: 1 }, async ({ world }) => {
    const { World } = await import(`../../../engine/page/world.ts?prb544e=${Date.now()}_${Math.random()}`)
    const device = world.poolBuffer ? {
      createBuffer(desc) { return { label: desc.label } },
      queue: { writeBuffer() {} },
    } : null
    // Real-ish merge returning a 12 KB synthesized Rows edit so ownedReachBytes + trimReach() are exercised end-to-end.
    const synthMerge = (_edits, _lod, x0, x1, z0, z1) => {
      const n = 600
      const words = new Int32Array(2 + n * 5)
      words[0] = 2; words[1] = n
      for (let i = 0; i < n; i++) { words[2 + i * 5] = x0; words[3 + i * 5] = x0 + 2; words[4 + i * 5] = 8; words[5 + i * 5] = z0; words[6 + i * 5] = 8 }
      return { words, box: [x0, 8, z0, x1, 9, z1] }
    }
    const bounded = new World(device, {
      grid: [4, 4, 4],
      levels: 5,
      poolWords: 65_536,
      workers: 1,
      maxEditsBytes: 64_000,
      maxReachBytes: 36_000,
      merge: synthMerge,
    })
    try {
      bounded.update([0, 32, 0])
      const crater = ball(20, 20, 20, 6, 0)
      const clearBox = boxes(new Int32Array([0, 16, 0, 16, 0, 16, 0]), [0, 0, 0, 16, 16, 16])
      bounded.edit(crater)
      bounded.edit(clearBox)
      // Add 10 distant Runs edits (~12 KB each -> ~120 KB > 64 KB cap) across x=0..1200.
      for (let i = 0; i < 10; i++) {
        bounded.edit(makeRunsEdit(i * 128, 8, 0, 600))
      }
      // Move eye 500 m east (x = 5000 cells) and add a nearby Runs edit.
      bounded.update([5000, 32, 0])
      const nearby = makeRunsEdit(5000, 8, 0, 400)
      bounded.edit(nearby)

      const done = bounded.done()
      assert.equal(done.length, 13, `world.done().length must stay monotonic (got ${done.length})`)
      const retainedEditBytes = done.reduce((n, e) => n + (e.words.length > 2 || e.words[0] === 0 || e.words[0] === 5 ? e.words.byteLength : 0), 0)
      assert.ok(retainedEditBytes <= 64_000, `retained edits bytes must stay <= 64_000 (got ${retainedEditBytes})`)
      assert.ok(done.includes(crater), 'Ball crater must never be pruned')
      assert.ok(done.includes(clearBox), 'Boxes clearing must never be pruned')
      assert.ok(done.includes(nearby), 'nearby Runs edit must survive pruning')
      // Pruned tombstones must preserve their original non-empty boxes for `world.swap([])` & `sun.spoil()` (P1-1).
      const prunedEntries = done.filter((e) => e.words.length === 2 && e.words[0] === 2 && e.words[1] === 0)
      assert.ok(prunedEntries.length > 0, 'at least one distant Runs edit was pruned')
      assert.ok(prunedEntries.every((e) => e.box[3] > e.box[0] && e.box[5] > e.box[2]),
        'every pruned tombstone must preserve its original bounding box')

      // Trigger `tidy()` across 5 separate columns (5 x 12 KB = 60 KB > 36 KB maxReachBytes) -> LRU trimReach must bound owned reach bytes <= 36 KB.
      for (let c = 0; c < 5; c++) {
        for (let k = 0; k < 4; k++) bounded.edit(makeRunsEdit(5000 + c * 64, 8 + k, 0, 20))
        const sx = Math.floor((5000 + c * 64) / 64)
        const list = bounded.getReach(0, sx, 0)
        bounded.tidy(list, 0, sx, 0)
      }
      assert.ok(bounded.reachBytes <= 36_000, `owned merged reachBytes must stay <= 36_000 (got ${bounded.reachBytes})`)

      // Returning to (0, 0) must still lazily reconstruct the surviving Ball crater and Boxes clearing.
      const restored = bounded.reaching(0, 0)
      assert.ok(restored.includes(crater) && restored.includes(clearBox),
        `Ball & Boxes must still reconstruct lazily on return (got ${restored.length} edits)`)

      // Mark a resident coarse sector READY over a pruned edit's box, then `world.swap([])` must mark it STALE (P1-1).
      const coarse = bounded.levels[4]
      const pbox = prunedEntries[0].box
      const csx = Math.floor(pbox[0] / (64 << 4)), csy = Math.floor(pbox[1] / (64 << 4)), csz = Math.floor(pbox[2] / (64 << 4))
      if (coarse.holds(csx, csy, csz)) {
        const slot = coarse.slot(csx, csy, csz)
        coarse.state[slot] = 3 // READY
        const old = bounded.swap([])
        assert.equal(old.length, done.length, 'swap([]) returns all monotonic edits including tombstones')
        assert.equal(coarse.state[slot], 4, 'swap([]) must mark resident sectors over pruned edit boxes STALE')
      }
    } finally {
      for (const w of bounded.workers) w.worker.terminate()
    }
  })
})

await check('#1443: the page bounds rehire and distinguishes overload from completion', async () => {
  const pending = new DisplayHits((await loadCore()).world_display_hit_limit())
  const hits = Array.from({ length: 64 }, (_, x) => ball(x, 800, 0, 12, 0))
  hits.forEach((hit, i) => pending.set(hit, i + 1))
  assert.equal(pending.size, 48)
  const replay = [...replayEdits(hits, pending)]
  assert.equal(replay.filter(a => a.displayHit).length, 48)
  assert.equal(replay[0].edit.length, 16 * hits[0].words.length, 'expired craters still replay as edits')
  pending.accept({ displayIncomplete: 32 })
  pending.accept({ displayDone: 64 })
  assert.equal(pending.size, 0)
  assert.deepEqual(hits.map(hit => !!hit.displayIncomplete), hits.map((_, i) => i < 16 || i === 31))
})

await check('#1443: expiring replay must not retire a live mover’s support geometry', async () => {
  const limit = (await loadCore()).world_display_hit_limit()
  for (const finish of ['progress', 'prefix', 'lost', 'reset']) {
    await withMockWorld({ levels: 1 }, ({ world }) => {
      const retired = []
      world.onRetireWalkIns = groups => retired.push(...groups)
      const pending = world.pendingDisplayHits = new DisplayHits(limit, id => world.editAt(id))
      for (const [group, z] of [[1, 0], [2, 12], [3, 4000]]) {
        world.edit({ ...rows([0, 5, 800, z, 11], [0, 800, z, 5, 801, z + 1]), walkInShell: true, walkInGroup: group })
      }
      const first = world.editCount + 1
      for (let i = 0; i <= limit; i++) {
        const hit = ball(i ? 8000 : 0, 800, 0, 12, 0)
        pending.set(hit, world.editCount + 1)
        world.edit(hit)
      }
      assert.equal(pending.size, limit)
      pending.accept({ displayIncomplete: world.editCount })
      assert.equal(world.retireWalkIns([1, 2]), false, 'a replay eviction lost the live hit')
      assert.equal(world.retireWalkIns([3]), true, 'an unrelated store stayed pinned')
      assert.deepEqual(retired, [3])
      pending.accept({ displayProgress: [[first, 4]] })
      assert.equal(world.retireWalkIns([1, 2]), false, 'partial progress is not completion')
      if (finish === 'progress') pending.accept({ displayProgress: [[first, -1]] })
      if (finish === 'prefix') pending.accept({ displayDone: first })
      if (finish === 'lost') pending.clearLiveChecks()
      if (finish === 'reset') pending.clear()
      assert.equal(world.retireWalkIns([1, 2]), true, 'stale protection after ' + finish)
      assert.deepEqual(retired, [3, 1, 2])
      assert.equal(pending.size, finish === 'reset' ? 0 : limit - 1, 'lost a replayable hit')
    })
  }
})

await check('#1443: disjoint overflow checks finish out of order across compaction', async () => {
  await withMockWorld({ levels: 1 }, ({ world }) => {
    world.onRetireWalkIns = () => {}
    const pending = world.pendingDisplayHits = new DisplayHits(2, id => world.editAt(id))
    for (let id = 1; id <= 69; id++) {
      const x = id * 500
      world.edit({ ...rows([x, x + 5, 800, 0, 11], [x, 800, 0, x + 5, 801, 1]), walkInShell: true, walkInGroup: id })
    }
    for (let id = 1; id <= 5; id++) {
      const hit = ball(id * 500, 800, 0, 1, 0)
      pending.set(hit, world.editCount + 1)
      world.edit(hit)
    }
    assert.ok(world.retireWalkIns(Array.from({ length: 64 }, (_, i) => i + 6)))
    assert.equal(world.done().length, 10, 'expected compaction before the receipts')
    pending.accept({ displayProgress: [[71, -1]] })
    assert.ok(world.retireWalkIns([2]))
    assert.ok(!world.retireWalkIns([1]) && !world.retireWalkIns([3]))
    pending.accept({ displayIncomplete: 70 })
    assert.ok(world.retireWalkIns([1]))
    assert.ok(!world.retireWalkIns([3]))
    pending.accept({ displayDone: 74 })
    assert.ok(world.retireWalkIns([3, 4, 5]))
  })
})

await check('#1443: older unordered shell exports cannot bypass the solver edit position', () => {
  const calls = []
  const core = {
    memory: new WebAssembly.Memory({ initial: 1 }), edits_room: () => 0,
    world_edit: after => calls.push(['ordered', after]),
    world_edit_walk_in: () => calls.push(['legacy']),
  }
  const words = rows([1, 2, 800, 32, 11], [1, 800, 32, 2, 801, 33]).words
  writeCoreEdits(core, words, 3, undefined, true)
  core.world_edit_walk_in = (after, group) => calls.push(['shell', after, group])
  writeCoreEdits(core, words, 4, 7, true)
  assert.deepEqual(calls, [['ordered', 3], ['shell', 4, 7]])
})

await check('#1443: buffered rubble owns its row before the extension is recovered', async () => {
  const { recoverShop } = await import('../places/sf/main/play-features.ts')
  const core = await loadCore()
  await withMockWorld({ levels: 1, merge: makeCoreMerge(core) }, ({ world }) => {
    const box = [2, 800, 2, 5, 801, 3]
    const source = rows([2, 5, 800, 2, 9], box)
    let buffered = true
    const put = () => {
      if (buffered) world.edit(rows([3, 4, 800, 2, 12], box))
      buffered = false
    }
    const deps = { world, put, mover: { shopWindows: true } }
    const edit = recoverShop(deps, source)
    world.edit(edit)
    for (const batch of replayEdits(world.done())) writeCoreEdits(core, batch.edit)
    assert.deepEqual([2, 3, 4].map(x => core.world_kind(x, 800, 2)), [9, 12, 9])
  })
})

await check('#1443: a surviving phone solver cut stays empty when a bay returns', async () => {
  const core = await loadCore()
  await withMockWorld({ levels: 1, merge: makeCoreMerge(core) }, ({ world }) => {
    const box = [2, 800, 2, 5, 801, 3]
    const shelf = rows([2, 5, 800, 2, 10], box)
    const cut = rows([3, 4, 800, 2, 0], box)
    cut.transient = { id: 5, age: 0, serials: [1], bytes: cut.words.byteLength, box }
    world.edit(cut)
    const covers = []
    const recovered = world.recoverWalkIn(shelf, 0, covers, true)
    writeCoreEdits(core, recovered.words, -1)
    assert.deepEqual([2, 3, 4].map(x => core.world_kind(x, 800, 2)), [10, 0, 10])
    assert.deepEqual(covers, [1], 'a retired cut releases the cell')
  })
})

await check('#1443: the real world, both tiers and a new mover agree after a shop leaves and returns', async () => {
  const { createWalkInManager } = await import('../../../engine/page/walkin-interiors.ts')
  const { synthesizeInteriorBlueprint } = await import('../../../engine/page/interiors.ts')
  const core = await loadCore()
  const merge = makeCoreMerge(core)
  let merges = 0
  await withMockWorld({ levels: 1, merge: (...args) => { merges++; return merge(...args) } }, async ({ world }) => {
    const place = { id: 'corner', name: 'Corner', x: 0, z: 0, nx: 0, nz: -1, category: 'grocery',
      widthM: 7.6, lot: { floorYCells: 800, depthM: 9 } }
    const commit = edit => {
      world.edit(edit)
      writeCoreEdits(core, edit.words, -1, edit.walkInGroup, edit.walkInShell)
      return world.editCount
    }
    world.onRetireWalkIns = ids => retireCoreEdits(core, Int32Array.from(ids), ids.length)
    const terrain = { ground_at: () => 800, world_kind: core.world_kind, memory: core.memory }
    let lastMask
    const manager = createWalkInManager({
      shopWindows: true, changes: world, land: terrain,
      pieces: { add: () => ({ destroy() {} }) }, hud: { panel: () => ({}), notice() {} },
      blueprintFor: p => synthesizeInteriorBlueprint(p), shellRetained: seq => world.hasLiveEdit(seq),
      retire: seqs => world.retireWalkIns(seqs),
      lay(edit, first = 0, covers) {
        const kept = world.recoverWalkIn(edit, first, covers, true)
        lastMask = edit.words
        // Own a separate copy so the test can discard only the cache.
        return kept && commit({ ...kept, words: kept.words.slice(), walkInShell: true, walkInGroup: world.editCount + 1 })
      },
    })
    const visit = (z, onFoot = false) => {
      for (let i = 0; i < 75; i++) manager.frame(1 / 60, { x: place.x, y: 80.1, z, yaw: Math.PI, onFoot, driving: !onFoot }, [place])
    }
    visit(-25)
    const stock = []
    for (let x = 12; x <= 30; x++) if ((core.world_kind(x, 816, 4) & 15) === 11) stock.push(x)
    assert.ok(stock.length >= 6, 'missing real stock')
    const x = stock[1], neighbor = stock.at(-2)
    const read = c => [c.world_kind(x, 816, 4), c.world_kind(neighbor, 816, 4), c.world_kind(x, 819, 4)]
    const before = read(core)
    assert.ok(before.every(Boolean), 'two bottles and the top of the target must exist')
    assert.equal(core.world_kind(0, 816, 0), 0, 'the doorway is already open')
    commit(rows([0, 1, 816, 0, 0], [0, 816, 0, 1, 817, 1]))
    visit(-25)
    assert.equal(manager.shopStats().rooms, 0, 'clearing empty doorway air opened a room for a driver')
    visit(-4, true)
    assert.equal(manager.shopStats().rooms, 1, 'a real approach still opens the room')
    visit(-85)
    world.swap([])
    core.world_forget()
    manager.reset()
    const pane = [x, 816, 0, x + 1, 817, 1]
    for (let i = 0; i < 64; i++) {
      commit(rows([x, x + 1, 816, 0, 0], pane))
      commit(boxes(Int32Array.of(x, x + 1, 816, 817, 0, 1, 11), pane))
    }
    merges = 0
    visit(-25)
    assert.equal(manager.shopStats().rooms, 0, 'repeated repairs on one pane opened a room')
    assert.ok(merges <= 3, 'repeated repairs rescanned the same pane for each cut: ' + merges)
    visit(-85)
    world.swap([])
    core.world_forget()
    manager.reset()
    visit(-25)
    // Lose the cached source of a live front. Check the real merger
    // with and without a surviving gap before deciding on an upgrade.
    for (const [hi, rooms] of [[x + 2, 0], [x + 1, 1]]) {
      structuredClone(lastMask, { transfer: [lastMask.buffer] })
      const bounds = [x, 816, 0, x + 2, 817, 1]
      commit(rows([x, x + 2, 816, 0, 0], bounds))
      commit(boxes(Int32Array.of(x, hi, 816, 817, 0, 1, 11), bounds))
      visit(-25)
      assert.equal(manager.shopStats().rooms, rooms, 'missing cache changed the repair decision')
      assert.equal(world.done().filter(e => e.walkInShell).length, 1 + rooms, 'rebuilding a mask duplicated the bay')
      visit(-85)
      world.swap([])
      core.world_forget()
      manager.reset()
      visit(-25)
    }
    // Repair between rasterization and publication, while off foot.
    for (const [hi, rooms] of [[x + 2, 0], [x + 1, 1]]) {
      const bounds = [x, 816, 0, x + 2, 817, 1]
      commit(rows([x, x + 2, 816, 0, 0], bounds))
      manager.frame(1 / 60, { x: place.x, y: 80.1, z: -25, yaw: Math.PI, onFoot: false, driving: true }, [place])
      assert.ok(manager.work().cells > 0 && !manager.shopStats().rooms, 'expected a pending breach upgrade')
      commit(boxes(Int32Array.of(x, hi, 816, 817, 0, 1, 11), bounds))
      visit(-25)
      assert.equal(manager.shopStats().rooms, rooms, 'a staged upgrade ignored the repair')
      visit(-85)
      world.swap([])
      core.world_forget()
      manager.reset()
      visit(-25)
    }
    // The later repair owns only its own cells. A partially repaired
    // strip is still a breach, a fully repaired strip is not.
    for (const [hi, rooms] of [[x + 1, 1], [x + 2, 0]]) {
      visit(-85)
      const box = [x, 816, 0, x + 2, 817, 1]
      commit(rows([x, x + 2, 816, 0, 0], box))
      commit(boxes(Int32Array.of(x, hi, 816, 817, 0, 1, 11), box))
      visit(-25)
      assert.equal(manager.shopStats().rooms, rooms, 'a repaired row still opened the extension')
    }
    visit(-85)
    world.swap([])
    core.world_forget()
    manager.reset()
    visit(-25)
    const hit = ball(x, 816, 4, 1, 0)
    commit(hit)
    commit(boxes(Int32Array.of(x, x + 1, 819, 821, 4, 6, 0), [x, 819, 4, x + 1, 821, 6]))
    const damaged = [0, before[1], 0]
    visit(-25)
    assert.equal(manager.shopStats().rooms, 1, 'a breach must open the extension')
    assert.deepEqual(read(core), damaged)
    visit(-4, true)
    assert.ok(manager.isWalkInReady(place.id))
    const pending = world.pendingDisplayHits = new DisplayHits(4)
    pending.set(hit, 2)
    visit(-85)
    assert.equal(world.done().filter(e => e.walkInShell).length, 2, 'evicted before the support decision')
    pending.clear()
    pending.set(ball(8000, 816, 8000, 1, 0), 3) // support work on a different block
    visit(-85)
    pending.clear()
    assert.equal(world.done().filter(e => e.walkInShell).length, 0, 'the shop still owns world rows after eviction')
    assert.equal(core.world_kind(neighbor, 816, 4), 0, 'the mover still collides with an evicted shelf')
    assert.equal(world.editBytes, hit.words.byteLength + 9 * 4, 'only the crater and one box cut are retained')
    visit(-25)
    assert.equal(manager.shopStats().rooms, 1, 'the returning driver can still see through the breach')
    assert.deepEqual(read(core), damaged)
    visit(-4, true)
    assert.deepEqual(read(core), damaged)
    assert.ok(manager.isWalkInReady(place.id))
    const replacement = await loadCore()
    for (const b of replayEdits(world.done())) writeCoreEdits(replacement, b.edit, b.after, b.editGroup, b.walkInShell)
    assert.deepEqual(read(replacement), damaged, 'replaying both tiers restored a cut or moved another item')
    assert.equal(world.done().filter(e => e.walkInShell).length, 2)
    const prior = new Set(world.done().filter(e => e.walkInShell).map(e => e.walkInGroup))
    terrain.memory = replacement.memory
    visit(-4, true)
    const fresh = world.done().filter(e => e.walkInShell)
    assert.equal(fresh.length, 2, 'a new survey orphaned the previous shell groups')
    assert.ok(fresh.every(e => !prior.has(e.walkInGroup)), 'old survey groups survived a reload')
    assert.deepEqual(read(core), damaged, 'a new survey restored damaged stock')
    // Snapshot imports go through change(), so they get group IDs.
    // Without the owner in the manager, even a grouped shell is orphaned.
    const { encodeWorldSnapshot, decodeWorldSnapshot } = await import('../../../engine/page/realms.ts')
    const snapshot = await encodeWorldSnapshot({
      look: 'day', physics: { gravityScale: 1, restitution: 0.5, timeScale: 1 }, rules: [], edits: world.done(),
    })
    const restored = (await decodeWorldSnapshot(snapshot)).edits
    visit(-85)
    manager.reset()
    world.swap([])
    core.world_forget()
    for (const e of world.editsFromSnapshot(restored)) commit(e)
    visit(-25)
    assert.deepEqual(read(core), damaged, 'restored shop lost its local damage')
    visit(-85)
    assert.equal(world.done().filter(e => e.walkInShell).length, 0, 'orphaned shell after snapshot eviction')
    assert.equal(core.world_kind(neighbor, 816, 4), 0, 'the restored shelf still collides')
    manager.reset()
    // The first surviving edit after a restore may be the original damage.
    for (let round = 0; round < 2; round++) {
      visit(-25)
      assert.deepEqual(read(core), damaged, 'damage older than the first surviving shell was overwritten')
      assert.equal(manager.shopStats().rooms, 1)
      visit(-85)
    }
    manager.reset()
    // Inspect real stock, independent of which tenant kit supplied it.
    // Prefer foliage when available. Check every surviving sample after
    // a cut, an approach, eviction, a manager reset and mover replacement.
    for (const category of ['florist', 'coffee']) {
      place.id = category
      place.category = category
      place.x += 160
      visit(-25)
      const cells = []
      for (let x = place.x * 10 - 31; x <= place.x * 10 + 31; x++) {
        for (let y = 806; y <= 821; y++) for (let z = 3; z <= 8; z++) {
          const kind = core.world_kind(x, y, z)
          if (kind) cells.push([x, y, z, kind])
        }
      }
      assert.ok(cells.length > 8, 'expected stock inside the ' + category)
      const target = cells.find(c => (c[3] & 15) === 13) ?? cells[Math.floor(cells.length / 2)]
      const [a, b, c] = target
      commit(boxes(Int32Array.of(a, a + 1, b, b + 1, c, c + 1, 0), [a, b, c, a + 1, b + 1, c + 1]))
      target[3] = 0
      const verify = reader => {
        for (const [x, y, z, kind] of cells) assert.equal(reader.world_kind(x, y, z), kind, category + ' stock moved')
      }
      visit(-4, true)
      assert.equal(manager.isWalkInReady(place.id), category === 'coffee')
      verify(core)
      visit(-85)
      manager.reset()
      visit(-25)
      verify(core)
      const next = await loadCore()
      for (const batch of replayEdits(world.done())) writeCoreEdits(next, batch.edit, batch.after, batch.editGroup, batch.walkInShell)
      verify(next)
      visit(-85)
      manager.reset()
    }
  })
})

await check('#1443: the page and phone mover retire stocked shell groups together under index pressure', async () => {
  const stock = 11 | 128 | (109 << 8)
  const room = { ...rows([32, 33, 800, 32, stock], [32, 800, 32, 33, 801, 33]), walkInShell: true, walkInGroup: 23 }
  const mover = await loadCore()
  mover.world_budget(2, 8, 48, 1200)
  mover.world_page_retires_edits()
  mover.world_set_focus(6000, 6000)
  for (const b of replayEdits([room])) writeCoreEdits(mover, b.edit, b.after, b.editGroup, b.walkInShell)
  for (let k = 0; k < 400; k++) {
    const x = 9000 + k * 96
    writeCoreEdits(mover, rows([x, x + 1, 800, 32, 8], [x, 800, 32, x + 1, 801, 33]).words)
  }
  assert.equal(mover.world_kind(32, 800, 32), stock, 'mover independently dropped a live shell')
  assert.equal(mover.world_kind(9000, 800, 32), 0, 'the ordinary rows should be pruned')
  await withMockWorld({ levels: 1, maxEditsBytes: 2048 }, async ({ world }) => {
    world.onRetireWalkIns = ids => retireCoreEdits(mover, Int32Array.from(ids), ids.length)
    world.edit(room)
    world.update([6000, 800, 6000])
    world.edit(makeRunsEdit(6000, 800, 6000, 120))
    assert.ok(!world.hasLiveEdit(1))
    assert.equal(mover.world_kind(32, 800, 32), 0, 'mover retained a retired shell')
  })
})

await check('#1443: pending shell protection fits the phone edit budget', async () => {
  await withMockWorld({ levels: 1, maxEditsBytes: 2048 }, async ({ world }) => {
    world.update([0, 800, 0])
    const pending = world.pendingDisplayHits = new DisplayHits((await loadCore()).world_display_hit_limit())
    const hits = [], shells = new Map()
    for (let x = 0; x < 12 * 200; x += 200) {
      world.update([x, 800, 0])
      world.edit({ ...makeRunsEdit(x, 800, 0, 32), walkInShell: true })
      const hit = ball(x, 800, 0, 1, 0)
      shells.set(hit, world.editCount)
      assert.ok(world.hasLiveEdit(shells.get(hit)), 'missing shell before the hit')
      pending.set(hit, world.editCount + 1)
      hits.push(hit)
      world.edit(hit)
    }
    world.update([6000, 800, 0])
    world.edit(makeRunsEdit(6000, 800, 0, 1))
    const held = world.done().filter(e => e.walkInShell).reduce((n, e) => n + e.words.byteLength, 0)
    assert.ok(held <= 2048, 'pinned ' + held + ' bytes of shells')
    assert.ok(pending.size > 0 && pending.size < hits.length)
    for (const hit of hits) {
      assert.ok(world.done().includes(hit), 'lost a committed crater')
      if (pending.has(hit)) assert.ok(world.hasLiveEdit(shells.get(hit)), 'pending hit lost its shell')
      assert.equal(!!hit.displayIncomplete, !pending.has(hit), 'lost protection must not look like completion')
    }
  })
})

await check('#1443: phone pruning waits for the replacement mover to finish a chip', async () => {
  const glass = 11 | 128 | (109 << 8)
  const bottle = x => ({ ...rows([
    ...[0, 1, 2, 3, 4].flatMap(y => [x, x + 1, 800 + y, 0, glass]),
    x + 12, x + 13, 804, 0, glass,
  ], [x, 800, 0, x + 13, 805, 1]), walkInShell: true })
  // Exercise both distant retirement and the near-block hard cap.
  for (const focus of [5000, 0]) {
    await withMockWorld({ levels: 1, maxEditsBytes: 2048, merge: makeCoreMerge(await loadCore()) }, async ({ world }) => {
      world.update([0, 800, 0])
      world.edit(bottle(0))
      const first = world.editCount
      world.edit(bottle(120))
      const other = world.editCount
      const at = [0, 800, 0]
      const crater = ball(...at, 1, 0)
      const hit = world.editCount + 1
      const pending = new Map([[crater, hit]])
      world.pendingDisplayHits = pending
      world.edit(crater)
      // The page got the decided rows but lost the full blast reply.
      // Apply that receipt on loss, even if a prop has since arrived.
      const live = await loadCore()
      writeCoreEdits(live, bottle(0).words, -1, undefined, true)
      const length = live.bodies_blast(...at, 1, -1, 0)
      const cuts = readSolver(wasmView(Uint32Array, live.memory, live.bodies_words(), length).slice()).edits.filter(e => e.displayCut)
      assert.equal(cuts.length, 1, 'missing decision on an immediate hit')
      world.edit(boxes(Int32Array.of(0, 1, 775, 803, 0, 1, 8), [0, 775, 0, 1, 803, 1]))
      // Replace the very top cell too. The late cut may remove the neck
      // but has no claim on a new cell where the cap used to be.
      world.edit(ball(0, 804, 0, 0, 8))
      world.update([focus, 800, 0])
      for (let i = 0; i < 16; i++) world.edit(makeRunsEdit(focus, 8 + i, 0, 12))
      assert.ok(!world.hasLiveEdit(other), 'an unrelated room should still retire')
      for (const cut of cuts) {
        assert.ok(cut.displayCut && cut.boxes)
        const permanent = world.uncoveredDisplayCut(boxes(cut.runs, cut.box), hit)
        assert.deepEqual(Array.from(permanent.words), [5, 1, 0, 1, 803, 804, 0, 1, 0], 'late cut erased the replacement cap')
        world.edit(permanent)
      }
      // A fresh solver only gets what survived pruning. No blast is repeated.
      const mover = await loadCore()
      const repeated = [], releases = []
      for (const b of replayEdits(world.done(), pending)) {
        writeCoreEdits(mover, b.edit, b.after, b.editGroup, b.walkInShell)
        if (!b.release) continue
        releases.push(b.displayHit)
        assert.equal(mover.world_kind(...at), glass, 'classify the original cells before applying the crater')
        const n = mover.bodies_replay_display_blast(...b.release, b.radius)
        repeated.push(...readSolver(wasmView(Uint32Array, mover.memory, mover.bodies_words(), n).slice()).edits)
      }
      assert.deepEqual(releases, [hit], 'the pending crater must get exactly one release')
      for (let i = 0; i < 90 && mover.bodies_display_status() === 1; i++) {
        const n = mover.bodies_advance(1 / 60)
        repeated.push(...readSolver(wasmView(Uint32Array, mover.memory, mover.bodies_words(), n).slice()).edits)
      }
      assert.equal(mover.bodies_display_status(), 0)
      assert.deepEqual(repeated, [], 'worker duplicated the saved cut')
      assert.equal(mover.world_kind(0, 802, 0), 8, 'the repair must remain')
      assert.equal(mover.world_kind(0, 804, 0), 8, 'the replacement cap must remain')
      assert.equal(mover.world_kind(0, 803, 0), 0, 'a later repair retroactively supported the neck')
      pending.clear()
      world.update([focus, 800, 0])
      assert.ok(!world.hasLiveEdit(first), 'the acknowledged shell must become prunable')
      world.update([0, 800, 0])
      const rebuilt = world.recoverWalkIn(bottle(0), first)
      const replay = await loadCore()
      assert.ok(rebuilt)
      // The re-laid shell omits cells owned by repairs. The retained
      // edit log supplies those cells, just as it does on a real return.
      for (const b of replayEdits(world.done())) writeCoreEdits(replay, b.edit, b.after, b.editGroup, b.walkInShell)
      assert.equal(replay.world_kind(0, 804, 0), 8, 'eviction dropped the repaired cap')
      writeCoreEdits(replay, rebuilt.words, -1, undefined, true)
      assert.equal(replay.world_kind(12, 804, 0), glass, 'the rest of the display must return')
      assert.equal(replay.world_kind(0, 803, 0), 0, 'pruning during rehire restored a floating neck')
      assert.equal(replay.world_kind(0, 804, 0), 8, 'rebuilding the room lost the replacement cap')
    })
  }
})

await check('#1443: a second shop can lose stock while the first hit still waits', async () => {
  await withMockWorld({ levels: 1, merge: makeCoreMerge(await loadCore()) }, async ({ world }) => {
    world.update([0, 800, 0])
    const a = ball(90, 800, 0, 1, 0), b = ball(0, 800, 0, 1, 0)
    world.edit(a)
    const pending = new Map([[a, world.editCount]])
    world.pendingDisplayHits = pending
    world.edit(ball(0, 803, 0, 0, 8))
    const box = [0, 803, 0, 1, 804, 1]
    world.edit({ ...rows([0, 1, 803, 0, 11 | 128 | (109 << 8)], box), walkInShell: true })
    world.edit(b)
    pending.set(b, world.editCount)
    const cut = boxes(Int32Array.of(0, 1, 803, 804, 0, 1, 0), box)
    assert.deepEqual(world.uncoveredDisplayCut(cut, pending.get(b)), cut, 'a superseded fill masked the second cut')
    world.edit(ball(0, 803, 0, 0, 8))
    assert.equal(world.uncoveredDisplayCut(cut, pending.get(b)), null, 'a repair after the second hit must win')
  })
})

await check('#1443: later rows and fine strokes own their cells on both a late cut and a room rebuild', async () => {
  await withMockWorld({ levels: 1, merge: makeCoreMerge(await loadCore()) }, async ({ world }) => {
    world.update([0, 800, 0])
    const glass = 11 | 128 | (109 << 8)
    const box = [-3, 803, -1, 4, 804, 0]
    const shell = { ...rows([-3, 4, 803, -1, glass], box), walkInShell: true }
    world.edit(shell)
    const first = world.editCount
    const crater = ball(0, 800, -1, 1, 0)
    world.edit(crater)
    const hit = world.editCount
    world.pendingDisplayHits = new Map([[crater, hit]])
    const replacement = rows([-2, -1, 803, -1, 8], box)
    const merged = rows([2, 3, 803, -1, 8], box)
    merged.words[0] = 2
    world.edit(replacement)
    world.edit(merged)
    world.edit(fineRows(Int32Array.of(-3, -1, 803 * 4 + 1, -1, 8), box, 4))
    world.edit(fineRows(Int32Array.of(10, 11, 803 * 8 + 7, -7, 8), box, 8))
    // Neither an empty nor a reversed fine interval may reserve x=0.
    world.edit(fineRows(Int32Array.of(1, 1, 803 * 4, -1, 8, 3, 2, 803 * 4, -1, 8), box, 4))
    const cut = boxes(Int32Array.of(-3, 4, 803, 804, -1, 0, 0), box)
    const exposed = [-3, 0, 3]
    assert.deepEqual(Array.from(world.uncoveredDisplayCut(cut, hit).words),
      [5, 3, ...exposed.flatMap(x => [x, x + 1, 803, 804, -1, 0, 0])], 'late cut erased newer construction')
    assert.deepEqual(Array.from(world.recoverWalkIn(shell, first).words).slice(1),
      [3, ...exposed.flatMap(x => [x, x + 1, 803, -1, glass])], 'returning overwrote newer construction')
  })
})

await check('#1443: a wide pending release retains a display beyond the crater', async () => {
  for (const radius of [1, 2, 12]) await withMockWorld({ levels: 1, maxEditsBytes: 2048 }, async ({ world }) => {
    world.update([0, 800, 0])
    const stock = x => ({ ...rows([x, x + 1, 800, 0, 11], [x, 800, 0, x + 1, 801, 1]), walkInShell: true })
    world.edit(stock(radius === 12 ? 160 : 18))
    const near = world.editCount
    world.edit(stock(250))
    const far = world.editCount
    const hit = ball(0, 800, 0, radius, 0)
    world.edit(hit)
    world.pendingDisplayHits = new Map([[hit, world.editCount]])
    world.update([5000, 800, 0])
    world.edit(makeRunsEdit(5000, 8, 0, 150))
    assert.ok(world.hasLiveEdit(near) && !world.hasLiveEdit(far), 'keep only shells within support reach')
  })
})

await check('#1443: a removable cover can retire after it masks an entire room', async () => {
  await withMockWorld({ levels: 1, maxEditsBytes: 2048, merge: makeCoreMerge(await loadCore()) }, async ({ world }) => {
    world.update([0, 800, 0])
    const shell = rows([0, 3, 800, 0, 11], [0, 800, 0, 3, 801, 1])
    const cover = rows([0, 3, 800, 0, 8], shell.box)
    world.edit(cover)
    const seq = world.editCount, owners = []
    assert.equal(world.recoverWalkIn(shell, 0, owners), null)
    assert.deepEqual(owners, [seq], 'the covering edit must stay associated with the room')
    world.update([5000, 800, 0])
    world.edit(makeRunsEdit(5000, 8, 0, 150))
    assert.ok(!world.hasLiveEdit(seq))
    assert.deepEqual(world.recoverWalkIn(shell, 0), shell)
    world.edit(ball(0, 800, 0, 5, 8))
    const permanent = []
    assert.equal(world.recoverWalkIn(shell, 0, permanent), null)
    assert.deepEqual(permanent, [])
  })
})

await check('#1443: two returns to a pruned walk-in keep the broken glass and both neighbours', async () => {
  const core = await loadCore()
  const glass = 11 | 128 | (109 << 8)
  const build = () => ({ ...rows([-5, 6, 800, 0, glass, 0, 1, 803, 0, glass], [-5, 800, 0, 6, 804, 1]), walkInShell: true })
  await withMockWorld({ levels: 1, maxEditsBytes: 2048, merge: makeCoreMerge(core) }, async ({ world }) => {
    world.update([0, 800, 0])
    const source = build(), impact = ball(0, 800, 0, 1, 0)
    world.edit(source)
    const first = world.editCount
    world.edit(impact)
    const batches = [...replayEdits(world.done())]
    assert.deepEqual(batches.map(b => !!b.walkInShell), [true, false], 'mover replay must keep the shell role separate')
    for (const b of batches) writeCoreEdits(core, b.edit, b.after, b.editGroup, b.walkInShell)
    // A neck three cells above the centre survives the blast but loses support.
    assert.equal(core.world_kind(0, 803, 0), glass)
    const neck = rows([0, 1, 803, 0, 0], [0, 803, 0, 1, 804, 1])
    const { edits: [debris, cut] } = readSolver(Uint32Array.from([
      1, 11, ...neck.box, ...neck.words.subarray(2),
      17, 13, ...neck.box, 0, 1, 803, 804, 0, 1, 0,
    ]))
    assert.ok(!debris.displayCut && cut.boxes && cut.displayCut, 'only the solver-marked boxes are durable')
    world.edit(boxes(cut.runs, cut.box))
    world.setEditFocus(5000, 0)
    let previous = first
    for (let visit = 0; visit < 2; visit++) {
      world.update([5000, 800, 0])
      world.edit(makeRunsEdit(5000, 8, 0, 150))
      assert.ok(!world.hasLiveEdit(previous), 'construction must actually retire')
      world.update([0, 800, 0])
      world.edit({ ...world.recoverWalkIn(build(), first), walkInShell: true })
      previous = world.editCount
      const replay = await loadCore()
      for (const b of replayEdits(world.done())) writeCoreEdits(replay, b.edit, b.after, b.editGroup, b.walkInShell)
      assert.equal(replay.world_kind(0, 803, 0), 0, 'a loose neck returned above the gap')
      assert.equal(replay.world_kind(0, 800, 0), 0, 'returning replaced the broken stock')
      for (const x of [-5, 5]) assert.equal(replay.world_kind(x, 800, 0), glass)
    }
    // Retire the second rebuild too. A live rebuild already owns its rows.
    world.update([5000, 800, 0])
    world.edit(makeRunsEdit(5000, 8, 0, 150))
    assert.ok(!world.hasLiveEdit(previous))
    world.update([0, 800, 0])
    const before = world.recoverWalkIn(build(), first)
    assert.ok(before)
    const rubble = boxes(Int32Array.of(-5, 6, 800, 804, 0, 1, 0), build().box)
    rubble.transient = { id: 1, age: 0, serials: [1], bytes: rubble.words.byteLength, box: rubble.box }
    world.edit(rubble)
    assert.deepEqual(world.recoverWalkIn(build(), first)?.words, before.words, 'temporary rubble changed the recovered stock')
    world.edit(ball(0, 800, 0, 10, 8))
    assert.equal(world.recoverWalkIn(build(), first), null, 'a solid fill covers every row of the recovered room')
  })
})

await check('#544: out-of-range solver edits retire from rendered columns and replay as transient while active', async () => {
  await withMockWorld({ maxEditsBytes: 3 << 20, levels: 1 }, ({ world }) => {
    world.update([32, 32, 32])
    world.setEditFocus(32, 32)
    const authored = ball(34, 34, 32, 2, 8)
    const rubble = rows([32, 33, 32, 32, 8], [32, 32, 32, 33, 33, 33])
    rubble.transient = { id: 1, age: 0, serials: [1], bytes: rubble.words.byteLength, box: rubble.box }
    world.edit(authored)
    world.edit(rubble)
    assert.deepEqual(world.reaching(0, 0), [authored, rubble])
    const replay = [...replayEdits(world.done())]
    assert.deepEqual(replay.map(({ editGroup }) => editGroup), [undefined, 1])
    world.setEditFocus(3200, 32)
    assert.deepEqual(world.reaching(0, 0), [authored])
    assert.equal(world.done().length, 2, 'stable edit positions survive retirement')
    assert.deepEqual([...replayEdits(world.done())].map(({ edit }) => edit), [authored.words])
  })
})

await check('#544: a clustered solver edit and every original record retire together at the 512-group cap', async () => {
  const [legacy, mover, page, restarted] = await Promise.all(Array.from({ length: 4 }, loadCore))
  for (const core of [legacy, mover, page, restarted]) {
    core.world_podium(1)
    core.world_budget(2, 8, 48, 1200)
    core.world_set_focus(0, 0)
  }
  mover.world_page_retires_edits()
  restarted.world_page_retires_edits()
  const merge = makeCoreMerge(page)
  await withMockWorld({ levels: 1, maxEditsBytes: 3 << 20, merge }, ({ world }) => {
    const y = 64, front = 12
    const baseline = rows([0, 32, y, front, 8], [0, y, front, 32, y + 1, front + 1])
    world.edit(baseline)
    for (const core of [legacy, mover, page]) writeCoreEdits(core, baseline.words)
    world.setEditFocus(0, 0)

    let serial = 0, groupId = 0
    const retirements = []
    world.onRetireTransient = (groups) => {
      const ids = groups.map(({ id }) => id)
      const serials = groups.flatMap(({ serials }) => serials)
      retirements.push(...ids)
      for (const core of [page, restarted]) retireCoreEdits(core, Int32Array.from(ids), ids.length)
      retireCoreEdits(mover, Int32Array.from(ids.concat(serials)), ids.length)
    }
    const release = (core, x, z) => {
      const room = core.edits_room(1)
      wasmView(Int32Array, core.memory, room, 1)[0] = 8
      const n = core.living_spawn(1, 1, 1, x, y, z, 1)
      const words = wasmView(Int32Array, core.memory, core.bodies_words(), n)
      assert.equal(words[0], 1, 'solver emitted a real ground edit')
      const edit = rows(words.subarray(8, 2 + words[1]), [x, y, z, x + 1, y + 1, z + 1])
      core.living_vanish(core.living_last())
      return edit
    }
    const cluster = (cells, compareLegacy = false) => {
      const pieces = cells.map(([x, z]) => {
        if (compareLegacy) release(legacy, x, z)
        return { ...release(mover, x, z), serial: ++serial }
      })
      const [group, ...otherGroups] = clusterBoxes(pieces)
      assert.equal(otherGroups.length, 0)
      const { box, items } = group
      const edit = merge(items, 0, box[0], box[3], box[2], box[5])
      edit.transient = {
        id: ++groupId, age: 0, serials: items.map((item) => item.serial), box,
        bytes: items.reduce((sum, item) => sum + item.words.byteLength, 0),
      }
      world.edit(edit)
      writeCoreEdits(page, edit.words, -1, edit.transient.id)
      world.pruneTransientEdits()
    }
    const first = [[1, front], [2, front]]
    cluster(first, true)
    // 513 original records, yet only two drawing clusters. Repeated releases hit the same adjacent cells.
    cluster(Array.from({ length: 511 }, () => [8, front]), true)
    assert.equal(legacy.world_kind(1, y, front), 8, 'the old mover cap restores the first cell early')
    assert.equal(page.world_kind(1, y, front), 0, 'the cleared cell is still drawn')
    assert.equal(mover.world_kind(1, y, front), 0, 'the managed mover retains the entire cluster')
    assert.deepEqual(retirements, [])

    for (let i = 2; i < 512; i++) cluster([[8, front]])
    assert.equal(mover.core_mem_stat(16), 1024, '512 groups still retain every original solver record')
    for (const { edit, editGroup, after } of replayEdits(world.done())) writeCoreEdits(restarted, edit, after, editGroup)
    cluster([[8, front]])
    assert.deepEqual(retirements, [1])
    assert.equal(world.reaching(0, 0).some((edit) => edit.transient?.id === 1), false)
    for (const core of [mover, page, restarted]) {
      for (const [x, z] of first) assert.equal(core.world_kind(x, y, z), 8, 'the whole first group retires')
      assert.equal(core.world_kind(8, y, front), 0, 'newer groups still apply')
    }
    // A sub-threshold nudge plus another edit used to trigger distance pruning only in the mover.
    for (const x of [-1550, -1620]) {
      mover.world_set_focus(x, 0)
      page.world_set_focus(x, 0)
      world.setEditFocus(x, 0)
    }
    assert.equal(mover.world_kind(8, y, front), 0)
    cluster([[-1400, front]])
    assert.deepEqual(world.reaching(0, 0), [baseline])
    for (const core of [mover, page, restarted]) assert.equal(core.world_kind(8, y, front), 8)
  })
})

// ── 10. #544f: World losslessly recycles idle maker worker above maxWorkerWasmBytes (with cooldown) ─
await check('#544f: World losslessly recycles maker worker above maxWorkerWasmBytes without incrementing crashed', async () => {
  const origWorker = globalThis.Worker
  const origGPUBuf = globalThis.GPUBufferUsage
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04 }
  const workers = []
  class MockWorker {
    onmessage = null
    onerror = null
    sent = []
    terminated = false
    constructor() { workers.push(this) }
    postMessage(msg) {
      if (msg?.tiles) { msg.tiles.close?.(); return }
      this.sent.push(msg)
    }
    terminate() { this.terminated = true }
  }
  globalThis.Worker = MockWorker
  const device = {
    createBuffer(desc) { return { label: desc.label } },
    queue: { writeBuffer() {} },
  }
  const { World } = await import(`../../../engine/page/world.ts?prb544f=${Date.now()}_${Math.random()}`)
  const world = new World(device, {
    grid: [4, 4, 4],
    levels: 1,
    poolWords: 65_536,
    workers: 2,
    maxWorkerWasmBytes: 50 << 20,
    recycleCooldownMs: 60_000,
    merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
  })
  try {
    world.update([0, 0, 0])
    const w0 = workers[0], w1 = workers[1]
    assert.equal(w0.sent.length, 2, 'worker 0 received 2 pipelined asks')
    assert.equal(w1.sent.length, 2, 'worker 1 received 2 pipelined asks')
    const [ask1, ask2] = w0.sent
    const [w1Ask1] = w1.sent
    // Answer 1 on w0 reports wasmBytes > 50 MiB -> w0 marks retiring and stamps cooldown; w0 must NOT terminate while ask2 is in flight.
    w0.onmessage({ data: { id: ask1.id, level: ask1.level, sx: ask1.sx, sz: ask1.sz, y0: ask1.y0, sizes: new Uint32Array(ask1.y1 - ask1.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0, wasmBytes: 56 << 20 } })
    // Cooldown must prevent w1 from simultaneously entering retiring while w0 is already draining.
    w1.onmessage({ data: { id: w1Ask1.id, level: w1Ask1.level, sx: w1Ask1.sx, sz: w1Ask1.sz, y0: w1Ask1.y0, sizes: new Uint32Array(w1Ask1.y1 - w1Ask1.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0, wasmBytes: 56 << 20 } })
    world.update([0, 0, 0])
    assert.equal(w0.terminated, false, 'retiring worker waits for in-flight ask2 before terminating')
    assert.equal(w0.sent.length, 2, 'retiring worker receives no new asks while draining')
    assert.equal(w1.sent.length, 3, 'non-retiring worker continues picking up asks under cooldown guard')
    assert.equal(workers.length, 2, 'replacement worker not spawned until drain finishes')

    // Answer 2 on w0 completes -> busy reaches 0 -> w0 terminated cleanly and replaced with fresh worker!
    w0.onmessage({ data: { id: ask2.id, level: ask2.level, sx: ask2.sx, sz: ask2.sz, y0: ask2.y0, sizes: new Uint32Array(ask2.y1 - ask2.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0, wasmBytes: 56 << 20 } })
    assert.equal(w0.terminated, true, 'drained worker terminated cleanly')
    assert.equal(workers.length, 3, 'fresh replacement worker hired')
    assert.equal(world.stats.crashed, 0, `lossless recycle must not increment stats.crashed (got ${world.stats.crashed})`)
    assert.equal(world.stats.lastFailure, null, 'lossless recycle must not set stats.lastFailure')

    world.update([0, 0, 0])
    assert.ok(workers[2].sent.length > 0, 'fresh worker immediately picks up remaining queued columns')
  } finally {
    for (const w of workers) w.terminate()
    globalThis.Worker = origWorker
    globalThis.GPUBufferUsage = origGPUBuf
  }
})

// ── 11. #544g: core.wasm phone world_budget bounds groundEditsBytes, nav tiles, and reclaims scratch ─
await check('#544g: core.wasm phone world_budget bounds groundEditsBytes (core_mem_stat(3)), nav tiles, and scratch', async () => {
  const core = await loadCore()
  core.world_budget(2, 8, 48, 1200)
  const push = (words) => {
    const ptr = core.edits_room(words.length)
    wasmView(Int32Array, core.memory, ptr, words.length).set(words)
    core.world_edit(-1)
  }
  push(Int32Array.of(0, 32, 32, 32, 8, 0))
  const runsPerEdit = 16_000
  const buf = new Int32Array(2 + runsPerEdit * 5)
  buf[0] = 1
  buf[1] = runsPerEdit
  for (let b = 0; b < 18; b++) {
    const bx = b * 100
    for (let r = 0; r < runsPerEdit; r++) {
      const o = 2 + r * 5
      buf[o] = bx + (r % 32); buf[o + 1] = bx + (r % 32) + 2; buf[o + 2] = 10 + (r % 16); buf[o + 3] = (r >> 5) % 64; buf[o + 4] = 8
    }
    push(buf)
  }
  // Move focus 500 m east via nav_bake_area (re-prunes even before any new edit arrives!).
  core.nav_bake_area(50_000, 50_000, 1, 1)
  const groundBytes = core.core_mem_stat(3)
  const scratchBytes = core.core_mem_stat(2)
  assert.ok(groundBytes <= (2 << 20) + (256 << 10), `phone groundEditsBytes must stay <= 2.25 MiB (got ${groundBytes})`)
  assert.ok(scratchBytes <= 256 * 1024, `world_edit must reclaim edits scratch (got ${scratchBytes})`)
  // Baking nav tiles across a long drive on phone must stay bounded <= 112 (vs 512 desktop).
  core.nav_reset()
  for (let s = 0; s < 16; s++) core.nav_bake_area(s * 400, 0, 2, 25)
  const navTiles = core.nav_tile_count()
  assert.ok(navTiles <= 112, `phone nav_tile_count must stay <= 112 (got ${navTiles})`)
})

// ── 12. #544h: worker.ts serializes concurrent asks so need() never overlaps Bay pack pins ───────
await check('#544h: worker.ts serializes concurrent asks so Bay tile fetches never overlap', async () => {
  const probe = `
    import { readFileSync } from 'node:fs'
    const wasmBytes = readFileSync('./page/core.wasm')
    const events = []
    const listeners = []
    const posted = []
    globalThis.self = {
      onmessage: null,
      addEventListener(type, fn) { if (type === 'message') listeners.push(fn) },
      postMessage(m) { events.push('post:' + m.id); posted.push(m) },
    }
    globalThis.location = new URL('http://localhost/page/worker.ts?bay=1')
    globalThis.fetch = async () => new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
    await import('./page/worker.ts')
    // Wire up tile MessagePort so we can observe exact tile ask timing.
    const { port1, port2 } = new MessageChannel()
    const pendingTiles = []
    port1.onmessage = (m) => {
      if ('id' in m.data) {
        events.push('tile:' + m.data.level + '/' + m.data.key)
        pendingTiles.push(() => port1.postMessage({ id: m.data.id, body: null }))
      }
    }
    const initEv = { data: { tiles: port2, levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }], keep: [4, 2, 1], heroes: [], squares: null, kerbs: null, bridges: null }, stopImmediatePropagation() {} }
    for (const fn of listeners) fn(initEv)

    const p1 = globalThis.self.onmessage({ data: { id: 1, level: 0, sx: 10, sz: 10, y0: 0, y1: 1, edits: new Int32Array(0), heights: new Int32Array(0) } })
    const p2 = globalThis.self.onmessage({ data: { id: 2, level: 0, sx: 100, sz: 100, y0: 0, y1: 1, edits: new Int32Array(0), heights: new Int32Array(0) } })
    await new Promise((r) => setTimeout(r, 60))
    const tilesDuringAsk1 = events.filter((e) => e.startsWith('tile:'))
    // Release ask1 tiles, wait for ask1 to finish and ask2 to start.
    while (pendingTiles.length) pendingTiles.shift()()
    await p1
    await new Promise((r) => setTimeout(r, 40))
    while (pendingTiles.length) pendingTiles.shift()()
    await p2
    port1.close()
    console.log(JSON.stringify({ tilesDuringAsk1, events, posted: posted.length }))
    process.exit(0)
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('../../../engine/', import.meta.url),
    encoding: 'utf8',
    timeout: 20_000,
  })
  const res = JSON.parse(out.trim().split('\n').at(-1))
  assert.equal(res.posted, 2, 'both asks answered')
  assert.ok(res.tilesDuringAsk1.length > 0 && res.tilesDuringAsk1.every((t) => !t.includes('2_2')),
    `ask2 tile (2_2) must not be requested while ask1 is still pending (got ${JSON.stringify(res.tilesDuringAsk1)})`)
  const post1Idx = res.events.indexOf('post:1')
  const ask2TileIdx = res.events.findIndex((e) => e.includes('2_2'))
  assert.ok(post1Idx >= 0 && ask2TileIdx > post1Idx,
    `ask2 tile fetch (${ask2TileIdx}) must begin strictly after ask1 finishes (${post1Idx}): ${JSON.stringify(res.events)}`)
})

// ── 13. #544i: mover.ts phone { bay } requests <= 4 L0 tiles (±1100) and coalesces overlapping updates ─
await check('#544i: mover.ts phone { bay } bounds L0 request to <= 4 tiles (never 9) and serializes updates', async () => {
  const probe = `
    import { readFileSync } from 'node:fs'
    const wasmBytes = readFileSync('./page/core.wasm')
    const listeners = []
    globalThis.self = {
      onmessage: null,
      addEventListener(type, fn) { if (type === 'message') listeners.push(fn) },
      postMessage() {},
    }
    globalThis.location = new URL('http://localhost/page/mover.ts?bay=1')
    globalThis.fetch = async () => new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
    await import('./page/mover.ts')
    const { port1, port2 } = new MessageChannel()
    const batch1L0 = []
    const allL0 = []
    const pending = []
    port1.onmessage = (m) => {
      if ('id' in m.data) {
        if (m.data.level === 0) allL0.push(m.data.key)
        pending.push(() => port1.postMessage({ id: m.data.id, body: null }))
      }
    }
    const initEv = { data: { tiles: port2, levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }], keep: [4, 2, 1], heroes: [], squares: null, kerbs: null, bridges: null }, stopImmediatePropagation() {} }
    for (const fn of listeners) fn(initEv)

    // Configure Phone tier (tier: 2).
    globalThis.self.onmessage({ data: { budget: { tier: 2, keeps: 16, maxBodies: 48, maxFires: 1200 } } })
    // Send three { bay } targets back-to-back:
    // 1) [2500, 2500] (exact L0 4-tile corner: must request <= 4 L0 tiles, never 9!)
    // 2) [13750, 3750] (tile 5_1 — must be coalesced away when target 3 arrives while batch 1 is in flight!)
    // 3) [23750, 3750] (tile 9_1 — followed by { forget: true }, which must NOT wipe pendingBay!)
    globalThis.self.onmessage({ data: { bay: [2500, 2500] } })
    globalThis.self.onmessage({ data: { bay: [13750, 3750] } })
    globalThis.self.onmessage({ data: { bay: [23750, 3750] } })
    globalThis.self.onmessage({ data: { forget: true } })
    await new Promise((r) => setTimeout(r, 80))
    batch1L0.push(...allL0)
    // Drain batch 1, then drain coalesced final target (9_1).
    while (pending.length) pending.shift()()
    await new Promise((r) => setTimeout(r, 60))
    while (pending.length) pending.shift()()
    await new Promise((r) => setTimeout(r, 40))
    port1.close()
    console.log(JSON.stringify({ batch1L0, allL0 }))
    process.exit(0)
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('../../../engine/', import.meta.url),
    encoding: 'utf8',
    timeout: 20_000,
  })
  const res = JSON.parse(out.trim().split('\n').at(-1))
  assert.ok(res.batch1L0.length === 4,
    `phone mover { bay } at exact L0 corner must request exactly 4 L0 tiles (got ${res.batch1L0.length}: ${JSON.stringify(res.batch1L0)})`)
  assert.ok(!res.batch1L0.some((k) => k.startsWith('5_') || k.startsWith('9_')),
    `queued { bay } must wait until batch 1 completes (batch1=${JSON.stringify(res.batch1L0)})`)
  assert.ok(!res.allL0.some((k) => k.startsWith('5_')),
    `superseded intermediate { bay } (5_1) must be coalesced away (all=${JSON.stringify(res.allL0)})`)
  assert.ok(res.allL0.some((k) => k.startsWith('9_')),
    `final { bay } (9_1) must survive { forget: true } and run once batch 1 completes (all=${JSON.stringify(res.allL0)})`)
})

await check('#1418: a mixed edit carries earlier owner cuts through two seams and survives compaction', async () => {
  await withMockWorld({}, async ({ world }) => {
    const prior = (y) => rows([0, 1, y, 0, 7], [0, y, 0, 1, y + 1, 1])
    const stroke = (y, n) => fineRows(Int32Array.of(0, n, y * n, 0, 0), [0, y, 0, 1, y + 1, 1], n)
    const lower = stroke(63, 8)
    const upper = stroke(127, 4)
    const mixed = { words: stream([prior(90), upper]), box: [0, 90, 0, 1, 128, 1] }
    const send = (edits) => world.columnEdits(edits, 0, 64, 128, 192, 0, 64, 0, 1).words
    const interior = prior(80)
    assert.deepEqual(send([interior, mixed]), stream([interior, mixed]), 'tag 3 behind tag 1')
    const earlier = prior(20)
    const chain = { words: stream([prior(90), lower, upper]), box: [0, 63, 0, 1, 128, 1] }
    assert.deepEqual(send([earlier, chain]), stream([earlier, chain]), 'two dependent records in one edit')
    assert.deepEqual(send([earlier, lower, upper]), stream([earlier, lower, upper]), 'include earlier owner history')
    assert.deepEqual(send([earlier, upper, lower]), stream([upper, lower]), 'a later stroke cannot affect an earlier one')
    const plan = planTidy([earlier, prior(40), mixed, prior(100)], (list) => {
      assert.ok(!list.includes(mixed), 'a stroke was folded into a row-only merge')
      return earlier
    }, 160_000)
    if (plan) assert.ok(plan.out.includes(mixed))
  })
})

await check('#1418: retiring interior rubble invalidates only connected ready and in-flight road sectors', async () => {
  const MISSING = 0, FLYING = 2, READY = 3, STALE = 4, STALE_FLYING = 5
  for (const [before, after] of [[READY, STALE], [FLYING, MISSING], [STALE_FLYING, STALE]]) {
    await withMockWorld({ levels: 1, surveyedWalls: true, bricks: true, maxEditsBytes: 3 << 20 }, ({ world }) => {
      world.update([32, 128, 32])
      world.setEditFocus(32, 32)
      const level = world.levels[0]
      const slot = (sy) => level.slot(0, sy, 0)
      const stroke = (y) => fineRows(Int32Array.of(0, 4, y * 4, 0, 0), [0, y, 0, 1, y + 1, 1])
      world.edit(stroke(64)) // Before the rubble. No dependency below it.
      const rubble = rows([0, 1, 80, 0, 7], [0, 80, 0, 1, 81, 1])
      rubble.transient = { id: 1, age: 0, serials: [1], bytes: rubble.words.byteLength, box: rubble.box }
      world.edit(rubble)
      world.edit(stroke(127))
      world.edit(stroke(191))
      for (const sy of [0, 1, 2, 3, 4]) {
        assert.ok(level.holds(0, sy, 0))
        level.state[slot(sy)] = before
        level.asked[slot(sy)] = 787
      }
      world.setEditFocus(3200, 32)
      world.take({ id: 787, level: 0, sx: 0, sz: 0, y0: 1, sizes: new Uint32Array(3), words: new Uint32Array(), ms: 0, refused: 0 })
      assert.deepEqual([0, 1, 2, 3, 4].map((sy) => level.state[slot(sy)]), [before, after, after, after, before])
    })
  }
})

await check('#1418: a seam stroke carries its owner’s budget history only on the affected side', async () => {
  await withMockWorld({}, async ({ world }) => {
    const stroke = (y, grain) => fineRows(Int32Array.of(0, grain, y * grain, 0, 0), [0, y, 0, 1, y + 1, 1], grain)
    const prior = (y) => rows([0, 1, y, 0, 7], [0, y, 0, 1, y + 1, 1])
    const below = [prior(70), stroke(90, 8)]
    const above = [prior(202), stroke(220, 4)]
    const send = (edit, pad = 1) => world.columnEdits([...below, ...above, edit], 0, 64, 128, 192, 0, 64, pad === 2 ? 1 : 0, pad).words
    for (const y of [126, 127, 192]) {
      const edit = stroke(y, y === 127 ? 4 : 8)
      assert.deepEqual(send(edit), stream([...(y === 192 ? above : below), edit]))
      assert.deepEqual(send(edit, 2), edit.words)
      assert.equal(send(edit, 0).length, 0)
    }
    for (const edit of [prior(127), stroke(128, 4), stroke(191, 8)]) assert.deepEqual(send(edit), edit.words)
  })
})

// ── 14. #544j: streamForColumn & splitWideRemovals bound worker edit transfers bit-exact with core.wasm ─
await check('#544j: streamForColumn & splitWideRemovals bound World.send() edit transfers bit-exact with make_sector', async () => {
  const wasmBytes = readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports

  // Wide-AABB Runs edit spanning two distant clusters (x=10..18, z=10..14 and x=580..588, z=580..584)
  // with 2,000 runs total (~40 KB), overlapping ~100 L0 columns in its union box.
  const runsList = []
  for (let i = 0; i < 1000; i++) {
    runsList.push(10, 18, 4 + (i % 16), 10 + (Math.floor(i / 16) % 16), 2)
  }
  for (let i = 0; i < 1000; i++) {
    runsList.push(580, 588, 4 + (i % 16), 580 + (Math.floor(i / 16) % 16), 3)
  }
  const wideRuns = rows(Int32Array.from(runsList), [10, 4, 10, 588, 20, 584])
  const wideBoxes = boxes(Int32Array.of(10, 18, 4, 12, 10, 16, 0, 580, 588, 4, 12, 580, 586, 0), [10, 4, 10, 588, 12, 586])
  const crater = ball(14, 8, 12, 4, 0)
  const allEdits = [crater, wideRuns, wideBoxes]

  // Verify bit-exact parity against core.wasm make_sector at lod=0 (touched & untouched columns) and lod=2 (whole=true).
  const runMake = (words, sx, sy, sz, lod) => {
    const ptr = core.edits_room(words.length)
    if (words.length) wasmView(Int32Array, core.memory, ptr, words.length).set(words)
    const n = core.make_sector(sx, sy, sz, lod)
    return n > 0 ? wasmView(Uint32Array, core.memory, core.tree_words(), n).slice() : new Uint32Array(0)
  }
  const fullStream = stream(allEdits)
  for (const [sx, sy, sz, lod] of [[0, 0, 0, 0], [4, 0, 4, 0], [9, 0, 9, 0], [0, 0, 0, 2], [2, 0, 2, 2]]) {
    const size = 64 << lod
    const { words: colWords } = streamForColumn(allEdits, sx * size, (sx + 1) * size, sy * size, (sy + 1) * size, sz * size, (sz + 1) * size, lod)
    const refTree = runMake(fullStream, sx, sy, sz, lod)
    const colTree = runMake(colWords, sx, sy, sz, lod)
    assert.deepEqual(colTree, refTree, `streamForColumn must be bit-exact with make_sector at (${sx},${sy},${sz}) lod=${lod}`)
  }

  // Verify World.send() on a 8x8 L0 grid transfers 0 edit bytes for untouched columns covered by wideRuns's union box.
  await withMockWorld({ grid: [8, 4, 8], levels: 1, poolWords: 65_536, workers: 1 }, async ({ world, workers }) => {
    world.edit(wideRuns)
    let sentEditBytes = 0
    let zeroEditAsks = 0
    let totalAsks = 0
    world.update([256, 32, 256])
    for (let step = 0; step < 80; step++) {
      const w = workers[0]
      if (!w.sent.length) break
      const batch = w.sent.splice(0)
      for (const ask of batch) {
        totalAsks++
        sentEditBytes += ask.edits.byteLength
        if (ask.edits.byteLength === 0) zeroEditAsks++
        w.onmessage?.({ data: { id: ask.id, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, sizes: new Uint32Array(ask.y1 - ask.y0 + 1), words: new Uint32Array(0), ms: 0.1, refused: 0 } })
      }
      world.update([256, 32, 256])
    }
    const naiveBytes = totalAsks * wideRuns.words.byteLength
    assert.ok(totalAsks >= 25 && zeroEditAsks >= 20, `untouched columns under wide union box must send 0 edit bytes (zero=${zeroEditAsks}/${totalAsks})`)
    assert.ok(sentEditBytes * 10 < naiveBytes, `column-filtered edit bytes (${sentEditBytes}) must be >10x smaller than unfiltered (${naiveBytes})`)
  })

  // Verify hollow-building lod=2 (whole=true) parity against core.wasm: opposite walls on the same (y,z) line
  // straddling a 128-cell boundary (x=100..104 and x=400..404) must stay bit-exact through both streamForColumn and splitWideRemovals.
  const hollowList = []
  for (let y = -4; y < 0; y++) {
    for (let z = 0; z < 4; z++) {
      hollowList.push(100, 104, y, z, 0, 400, 404, y, z, 0)
    }
  }
  const hollowRuns = Int32Array.from(hollowList)
  const hollowBox = [100, -4, 0, 404, 0, 4]
  const hollowEdit = rows(hollowRuns, hollowBox)
  const hollowSplit = splitWideRemovals(hollowRuns, hollowBox)
  const refHollowL2 = runMake(stream([hollowEdit]), 0, -1, 0, 2)
  const splitHollowL2 = runMake(stream(hollowSplit), 0, -1, 0, 2)
  assert.deepEqual(splitHollowL2, refHollowL2, 'splitWideRemovals must preserve lod=2 whole=true hollow-building gap clearing')
  const { words: colHollowWords } = streamForColumn([hollowEdit], 0, 256, -256, 0, 0, 256, 2)
  const colHollowL2 = runMake(colHollowWords, 0, -1, 0, 2)
  assert.deepEqual(colHollowL2, refHollowL2, 'streamForColumn must preserve lod=2 whole=true hollow-building gap clearing')

  // Verify unsorted tag=1 runs with intervening out-of-column z=900 runs stay bit-exact at lod=2 (lib.rs:360 flush rule).
  // Use a 4x4 (y=-4..-1, z=0..3) cross-section so merged walls vs flushed walls genuinely produce different lod=2 trees.
  const unsortedList = []
  for (let y = -4; y < 0; y++) {
    for (let z = 0; z < 4; z++) {
      unsortedList.push(100, 104, y, z, 0, 100, 104, y, 900, 0, 400, 404, y, z, 0)
    }
  }
  const unsortedRuns = rows(Int32Array.from(unsortedList), [100, -4, 0, 404, 0, 901])
  const refUnsortedL2 = runMake(stream([unsortedRuns]), 0, -1, 0, 2)
  assert.notDeepEqual(refUnsortedL2, refHollowL2, 'unsorted intervening z=900 run must genuinely differ from merged hollow walls at lod=2')
  const { words: colUnsortedWords } = streamForColumn([unsortedRuns], 0, 256, -256, 0, 0, 256, 2)
  const colUnsortedL2 = runMake(colUnsortedWords, 0, -1, 0, 2)
  assert.deepEqual(colUnsortedL2, refUnsortedL2, 'streamForColumn must match core.wasm on unsorted tag=1 runs at lod=2')

  // Verify splitWideRemovals splits sorted city-spanning kind=0 burn runs on distinct (y,z) lines into tight buckets,
  // while matching core.wasm bit-for-bit and leaving mixed/unsorted runs intact.
  const burnRuns = Int32Array.of(
    10, 14, -2, 10, 0,
    900, 904, -2, 900, 0,
    12, 16, -1, 12, 0,
    902, 906, -1, 902, 0,
  )
  const burnBox = [10, -2, 10, 906, 0, 903]
  const split = splitWideRemovals(burnRuns, burnBox)
  assert.equal(split.length, 2, `distant kind=0 fires must split into 2 tight edits (got ${split.length})`)
  assert.ok(split.every((e) => e.box[3] - e.box[0] < 64 && e.box[5] - e.box[2] < 64), 'each split removal bucket has a tight AABB')
  assert.deepEqual(runMake(stream(split), 0, -1, 0, 2), runMake(stream([rows(burnRuns, burnBox)]), 0, -1, 0, 2), 'split disjoint fires match core.wasm at lod=2')
  const mixedRuns = Int32Array.of(10, 14, 5, 10, 0, 900, 904, 5, 900, 2)
  const unsplit = splitWideRemovals(mixedRuns, [10, 5, 10, 904, 6, 901])
  assert.equal(unsplit.length, 1, 'mixed non-zero runs must stay unsplit to preserve exact ordering')
})

// ── 15. #544k: pieces.ts sortFaces bounded scratch reuse (zero stale smooth words/mask) & the phone packCache budget ─
await check('#544k: pieces.ts sortFaces reuses words+mask scratch cleanly and the phone packCache stays 8', async () => {
  let wordsAlloc = 0
  let maskAlloc = 0
  let wordsBuf = new Uint32Array(0)
  let maskBuf = new Uint8Array(0)
  const scratch = {
    words(need) {
      if (need > wordsBuf.length) { wordsBuf = new Uint32Array(Math.max(4096, need)); wordsAlloc++ }
      return wordsBuf
    },
    mask(need) {
      if (need > maskBuf.length) { maskBuf = new Uint8Array(Math.max(256, need)); maskAlloc++ }
      return maskBuf
    },
  }
  const smoothBorn = {
    id: 1, cells: 4, low: [0, 0, 0], size: [4, 4, 4], com: [2, 2, 2],
    faces: Uint32Array.of(0, (2 << 16) | 1, 1, (2 << 16) | 1),
    smooth: Uint32Array.of(0xdead0001, 0xdead0002, 0xdead0003, 0xdead0004, 0xbeef0001, 0xbeef0002, 0xbeef0003, 0xbeef0004),
  }
  const r1 = sortFaces(smoothBorn, undefined, [], scratch)
  assert.equal(r1.sorted[2], 0xdead0001, 'smooth words copied into scratch')
  const plainBorn = {
    id: 2, cells: 4, low: [0, 0, 0], size: [4, 4, 4], com: [2, 2, 2],
    faces: Uint32Array.of(0, (3 << 16) | 1, 1, (3 << 16) | 1),
  }
  const r2 = sortFaces(plainBorn, undefined, [], scratch)
  assert.equal(wordsAlloc, 1, 'second upload reuses existing scratch words buffer with 0 new allocations')
  assert.equal(r2.sorted[2] | r2.sorted[3] | r2.sorted[4] | r2.sorted[5] | r2.sorted[8] | r2.sorted[9] | r2.sorted[10] | r2.sorted[11], 0,
    'non-smooth upload into reused scratch must zero smooth words 2..5')

  // Exercise openings path (both opening-wall zeroing of words 2..5 and scratch.mask reuse with stale-bit clearing).
  // Fill the entire wordsBuf with non-zero sentinel bytes (including index >= 12 where the opening wall lands) so
  // omitting zeroing of opening-wall words 2..5 would immediately fail.
  wordsBuf.fill(0xdeadbeef)
  const openingBorn = {
    id: 3, cells: 4, low: [0, 0, 0], size: [4, 4, 4], com: [2, 2, 2],
    faces: Uint32Array.of(0, (3 << 16) | (1 << 8) | 2, 2, (3 << 16) | (1 << 8) | 2),
  }
  const opening = {
    removed: new Set([0]),
    walls: Uint32Array.of(2, (5 << 16) | 1),
  }
  const r3 = sortFaces(openingBorn, undefined, [opening], scratch)
  const r3Snap = r3.sorted.subarray(0, r3.count * 6).slice()
  assert.equal(r3.count, 3, 'opening upload keeps 1 split survivor + 1 unsplit face + 1 opening wall face')
  // Dirty maskBuf with stale split flags before reusing scratch: if fill(0) were skipped, face 1 (long=2) would wrongly split to count=4.
  maskBuf.fill(1)
  const r4 = sortFaces(openingBorn, undefined, [opening], scratch)
  assert.equal(wordsAlloc, 1, 'opening uploads reuse scratch words buffer')
  assert.equal(maskAlloc, 1, 'consecutive opening uploads reuse scratch mask buffer')
  const wallOff = 2 * 6
  assert.equal(r3Snap[wallOff], 2, 'opening wall face word 0 written at solid-to-glass boundary')
  assert.equal(r3Snap[wallOff + 2] | r3Snap[wallOff + 3] | r3Snap[wallOff + 4] | r3Snap[wallOff + 5], 0,
    'opening wall words 2..5 zeroed in reused scratch')
  assert.equal(r4.count, 3, 'reused mask clears stale split bits so non-overlapping long=2 face stays unsplit')
  assert.deepEqual(r4.sorted.subarray(0, r4.count * 6), r3Snap, 'reused mask produces identical sorted output')

  assert.equal(BUDGETS.phone.packCache, 8, 'phone packCache allows 8 small packs within 16 MiB packBytes cap')
})

// ── 16. #544l: worker.ts scratch buffer preserves prior sectors across mid-column growth & oversized reset ───
await check('#544l: worker.ts scratch preserves all sectors across 16K and >256K mid-column growth', async () => {
  const workerPath = new URL('../../../engine/page/worker.ts', import.meta.url).href
  const script = `
    import { registerHooks } from 'node:module'
    const mem = new WebAssembly.Memory({ initial: 64 })
    const spanAt = 0
    const treeAt = 1024
    let calls = 0
    const sectorSizes = [10000, 10000, 150000, 150000]
    const sectorMarkers = [0xaa000001, 0xaa000002, 0xbb000001, 0xbb000002]
    const fakeCore = {
      memory: mem,
      edits_room() { return 64 },
      fine_cells() {},
      fine_refused() { return 0 },
      sector_span() {
        const v = new Int32Array(mem.buffer, spanAt, 2)
        v[0] = 0; v[1] = 3
        return spanAt
      },
      make_sector(_sx, sy) {
        const idx = calls++
        const n = sectorSizes[idx]
        const marker = sectorMarkers[idx]
        const out = new Uint32Array(mem.buffer, treeAt, n)
        out.fill(marker)
        return n
      },
      make_finer() { return 0 },
      tree_words() { return treeAt },
    }
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === './bay.ts') return { url: 'vw-mock:bay', shortCircuit: true }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        if (url === 'vw-mock:bay') {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export const open = async () => globalThis.__fakeCore; export const need = async () => true; export const dropped = () => {}; export const levels = () => []',
          }
        }
        return nextLoad(url, context)
      },
    })
    globalThis.__fakeCore = fakeCore
    const answers = []
    globalThis.self = {
      onmessage: null,
      postMessage(msg) { answers.push(msg) },
    }
    await import(${JSON.stringify(workerPath)})
    // Ask 1: sy=-1 (EARTH=1), sy=0 (10000), sy=1 (10000) -> crosses 16_384 mid-column!
    await globalThis.self.onmessage({ data: { id: 1, level: 0, sx: 0, sz: 0, y0: -1, y1: 1, edits: new Int32Array(0), heights: new Int32Array(0) } })
    // Ask 2: sy=-1 (EARTH=1), sy=0 (150000), sy=1 (150000) -> crosses 262_144 (MAX_SCRATCH_WORDS) mid-column & resets after!
    await globalThis.self.onmessage({ data: { id: 2, level: 0, sx: 0, sz: 0, y0: -1, y1: 1, edits: new Int32Array(0), heights: new Int32Array(0) } })
    const a1 = answers[0], a2 = answers[1]
    const ok1 = a1.words[0] === 1 && a1.words[1] === 0xaa000001 && a1.words[10000] === 0xaa000001 && a1.words[10001] === 0xaa000002 && a1.words[20000] === 0xaa000002
    const ok2 = a2.words[0] === 1 && a2.words[1] === 0xbb000001 && a2.words[150000] === 0xbb000001 && a2.words[150001] === 0xbb000002 && a2.words[300000] === 0xbb000002
    console.log(JSON.stringify({ ok1, ok2, len1: a1.words.length, len2: a2.words.length, s1: [a1.words[0], a1.words[1], a1.words[10001]], s2: [a2.words[0], a2.words[1], a2.words[150001]] }))
  `
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  const res = JSON.parse(raw.trim().split('\n').pop())
  assert.equal(res.len1, 20001, `ask 1 word count matches (got ${res.len1})`)
  assert.equal(res.ok1, true, `ask 1 preserves EARTH and sector 0 across 16K scratch growth (${JSON.stringify(res.s1)})`)
  assert.equal(res.len2, 300001, `ask 2 word count matches (got ${res.len2})`)
  assert.equal(res.ok2, true, `ask 2 preserves EARTH and sector 0 across >256K scratch growth (${JSON.stringify(res.s2)})`)

  // Verify releaseBuffer() synchronously frees native ArrayBuffer backing without waiting for V8 GC (#544).
  const beforeAb = process.memoryUsage().arrayBuffers
  const bufs = Array.from({ length: 16 }, () => new Uint8Array(1024 * 1024))
  for (const b of bufs) b[0] = 1
  const peakAb = process.memoryUsage().arrayBuffers
  for (const b of bufs) releaseBuffer(b.buffer)
  const afterAb = process.memoryUsage().arrayBuffers
  assert.ok(peakAb - beforeAb >= 15 * 1024 * 1024, `test allocated >=15 MiB backing (delta=${peakAb - beforeAb})`)
  assert.ok(afterAb - beforeAb <= 1024 * 1024, `releaseBuffer must synchronously drop backing back to baseline (delta=${afterAb - beforeAb})`)
  // Idempotent on already-detached buffers and null/undefined.
  releaseBuffer(bufs[0].buffer)
  releaseBuffer(null)
  releaseBuffer(undefined)
})

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\npool-and-reach-bounds: ok')
