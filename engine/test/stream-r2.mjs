// Regression checks for #1617 (Stream R2: Zero-stutter high-speed traversal + Owner Amendment):
//   1. Toroidal strip invalidation for SunMaps.age(level, shift) (only newly wrapped strip tiles aged)
//   2. Toroidal 3D slab updates for gi-world.ts (planGiSlabShift + overlap copyTextureToTexture)
//   3. Off-main-rAF time-sliced + double-buffered roadField / wallField / roadFinish survey scheduler
//   4. Slab/page-bucketed Pool zero fragmentation thrash over 5-minute simulated 150 mph churn
//   5. Coalesced ring-buffered SectorUploadRing (`copyBufferToBuffer`) + strict per-frame byte budget
//   6. Safe worker-side askOnAnswer + tidyOnMakers on all tiers + no mid-drive worker recycling
//   7. Owner Amendment: asymmetric velocity-biased clipmap centering + braking re-centering
//   8. Owner Amendment: breadcrumb trail eviction hysteresis (World GPU cache + bay.ts tiles)
//   9. Owner Amendment: turn-burst bandwidth reallocation (yaw-rate spike, rear ask cancel, .far pause)
//
//   node engine/test/stream-r2.mjs
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { SunMaps } from '../page/sun.ts'
import { planGiSlabShift } from '../page/gi-world.ts'
import { createSurveyScheduler } from '../page/survey-scheduler.ts'
import { SectorUploadRing, SECTOR_RING_SLOTS, SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES } from '../page/sector-upload.ts'
import {
  BREADCRUMB_TTL_MS,
  ClipmapCenterBias,
  TurnBurstController,
} from '../page/stream-traversal.ts'
import { clearBreadcrumbs, isBreadcrumbTile, recordBreadcrumb } from '../page/bay.ts'
import { ROAD_WORDS } from '../page/road-surface.ts'
import { Pool, SLAB_CLASSES, SLAB_PAGE_WORDS, World } from '../page/world.ts'
import { rows } from '../page/edits.ts'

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

function createRingMockDevice() {
  const writes = []
  const copies = []
  const submits = []
  const buffers = []
  const origUsage = globalThis.GPUBufferUsage
  const origTexUsage = globalThis.GPUTextureUsage
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40 }
  globalThis.GPUTextureUsage = { RENDER_ATTACHMENT: 0x10, STORAGE_BINDING: 0x08, TEXTURE_BINDING: 0x04, COPY_SRC: 0x01, COPY_DST: 0x02 }
  const device = {
    createBuffer(desc) {
      const b = { label: desc.label ?? '', size: desc.size, usage: desc.usage, destroyed: false, destroy() { this.destroyed = true } }
      buffers.push(b)
      return b
    },
    createTexture(desc) {
      return {
        label: desc.label ?? '',
        size: desc.size,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView() { return {} },
        destroy() { this.destroyed = true },
      }
    },
    createCommandEncoder(desc) {
      const batch = []
      return {
        label: desc?.label ?? '',
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          batch.push({ src: src.label, srcOff, dst: dst.label, dstOff, size })
        },
        finish() { return { batch } },
      }
    },
    queue: {
      writeBuffer(buf, offset, data, dataOffset = 0, size) {
        const bytes = size !== undefined
          ? size * (data.BYTES_PER_ELEMENT ?? 1)
          : data.byteLength
        writes.push({ buf: buf.label, offset, bytes })
      },
      submit(cmds) {
        for (const c of cmds) {
          submits.push(c.batch.length)
          for (const cp of c.batch) copies.push(cp)
        }
      },
    },
  }
  const restore = () => {
    globalThis.GPUBufferUsage = origUsage
    globalThis.GPUTextureUsage = origTexUsage
  }
  return { device, writes, copies, submits, buffers, restore }
}

// ── 1. Toroidal strip invalidation for SunMaps.age(level, shift) ─────────────────────────────────
await check('1. SunMaps.age(level, shift) invalidates only newly wrapped strip tiles (not full cascade)', () => {
  const { device, restore } = createRingMockDevice()
  try {
    // Test both overhead sun and angled SF midday sun.
    for (const [label, sunVec, maxAgedShare] of [
      ['overhead', [0.05, 0.995, 0.05], 0.25],
      ['sf-midday', [0.42, 0.78, 0.46], 0.45],
    ]) {
      const sun = new SunMaps(device, 3, sunVec, 1024)
      const eye = [516_000, 120, 664_000]
      // Draw every tile across all 3 levels (3 x 225 = 675 active tiles).
      let step = 0
      do { sun.plan(eye, 16, true); step++ } while (step < 60 && sun.undrawn > 0)
      assert.equal(sun.undrawn, 0, `${label}: all tiles drawn`)

      const ox = Math.floor(eye[0] / 64) - 8
      const oy = Math.floor(eye[1] / 64) - 4
      const oz = Math.floor(eye[2] / 64) - 8
      const aged = sun.age(0, {
        oldOrigin: [ox, oy, oz],
        newOrigin: [ox + 1, oy, oz],
        grid: [16, 8, 16],
      })
      const share = aged / (sun.tiles * sun.tiles)
      assert.ok(aged > 0, `${label}: 1-sector shift must age strip tiles (got ${aged})`)
      assert.ok(share <= maxAgedShare, `${label}: aged share ${(share * 100).toFixed(1)}% exceeds ${(maxAgedShare * 100).toFixed(0)}% (aged=${aged}/256)`)
      assert.equal(sun.lastAged, aged)

      // Zero shift ages 0 tiles.
      assert.equal(sun.age(0, { oldOrigin: [ox, oy, oz], newOrigin: [ox, oy, oz], grid: [16, 8, 16] }), 0)

      // Teleport (>= grid) falls back to full invalidation.
      const fullAged = sun.age(0, { oldOrigin: [ox, oy, oz], newOrigin: [ox + 20, oy, oz], grid: [16, 8, 16] })
      assert.equal(fullAged, 256, `${label}: teleport must invalidate full cascade`)
      sun.destroy()
    }
  } finally {
    restore()
  }
})

// ── 2. Toroidal 3D slab updates for gi-world.ts ──────────────────────────────────────────────────
await check('2. gi-world.ts planGiSlabShift computes exact 3D overlap blits & >80% voxel work reduction', () => {
  const dims = [64, 32, 64]
  const total = 64 * 32 * 64

  // First frame -> full.
  const init = planGiSlabShift([0, 0, 0], [100, 0, 200], dims, false, false)
  assert.equal(init.mode, 'full')
  assert.equal(init.newSlabVoxels, total)

  // Steady frame -> steady.
  const steady = planGiSlabShift([100, 0, 200], [100, 0, 200], dims, true, false)
  assert.equal(steady.mode, 'steady')
  assert.equal(steady.newSlabVoxels, 0)

  // Smooth +4 X shift -> 60x32x64 copied from src[4,0,0] to dst[0,0,0]; only 4x32x64 (6.25%) newly voxelized!
  const shiftPosX = planGiSlabShift([100, 0, 200], [104, 0, 200], dims, true, false)
  assert.equal(shiftPosX.mode, 'slab')
  assert.deepEqual(shiftPosX.srcOrigin, [4, 0, 0])
  assert.deepEqual(shiftPosX.dstOrigin, [0, 0, 0])
  assert.deepEqual(shiftPosX.copySize, [60, 32, 64])
  assert.equal(shiftPosX.newSlabVoxels, 4 * 32 * 64)
  assert.ok(shiftPosX.newSlabVoxels / total <= 0.07, '1-step X shift voxelizes <= 7% of volume')

  // Smooth -4 Z shift -> 64x32x60 copied from src[0,0,0] to dst[0,0,4].
  const shiftNegZ = planGiSlabShift([100, 0, 200], [100, 0, 196], dims, true, false)
  assert.equal(shiftNegZ.mode, 'slab')
  assert.deepEqual(shiftNegZ.srcOrigin, [0, 0, 0])
  assert.deepEqual(shiftNegZ.dstOrigin, [0, 0, 4])
  assert.deepEqual(shiftNegZ.copySize, [64, 32, 60])
  assert.equal(shiftNegZ.newSlabVoxels, 64 * 32 * 4)

  // Diagonal (+4, 0, -4) shift -> 60x32x60 overlap, < 13% newly voxelized.
  const shiftDiag = planGiSlabShift([100, 0, 200], [104, 0, 196], dims, true, false)
  assert.equal(shiftDiag.mode, 'slab')
  assert.deepEqual(shiftDiag.srcOrigin, [4, 0, 0])
  assert.deepEqual(shiftDiag.dstOrigin, [0, 0, 4])
  assert.deepEqual(shiftDiag.copySize, [60, 32, 60])
  assert.ok(shiftDiag.newSlabVoxels / total < 0.13)

  // Teleport (>= dim) or forceFull -> full.
  assert.equal(planGiSlabShift([100, 0, 200], [164, 0, 200], dims, true, false).mode, 'full')
  assert.equal(planGiSlabShift([100, 0, 200], [104, 0, 200], dims, true, true).mode, 'full')
})

// ── 3. Off-main-rAF time-sliced + double-buffered survey scheduler ───────────────────────────────
await check('3. SurveyScheduler runs 0 synchronous Wasm calls inside live rAF and caps 1 GPU upload/frame', () => {
  const queue = []
  let nextHandle = 1
  const sched = createSurveyScheduler(
    (fn) => { const h = nextHandle++; queue.push({ h, fn }); return h },
    (h) => { const i = queue.findIndex((q) => q.h === h); if (i >= 0) queue.splice(i, 1) },
  )

  const mem = new WebAssembly.Memory({ initial: 16 })
  let epoch = 1
  let inRaf = false
  let wasmInRaf = 0
  let finishCalls = 0, roadCalls = 0, wallCalls = 0
  const roadPtr = 4096, walkPtr = 4096 + (ROAD_WORDS + 16) * 4, wallPtr = 4096 + 80_000 * 4
  const core = {
    memory: mem,
    bay_road_epoch: () => epoch,
    bay_marks_room: () => 128,
    bay_road_finish: () => { if (inRaf) wasmInRaf++; finishCalls++; epoch++; return 1 },
    bay_road_field: (x, z) => {
      if (inRaf) wasmInRaf++
      roadCalls++
      const f = new Float32Array(mem.buffer, roadPtr, ROAD_WORDS + 1)
      f[0] = x; f[1] = z; f[ROAD_WORDS] = 0
      return roadPtr
    },
    bay_road_field_words: () => ROAD_WORDS + 1,
    bay_sidewalks: () => walkPtr,
    bay_sidewalk_words: () => 32,
    bay_wall_field: (x, z) => {
      if (inRaf) wasmInRaf++
      wallCalls++
      const f = new Float32Array(mem.buffer, wallPtr, 64)
      f[0] = x; f[1] = z; f[2] = 80
      return wallPtr
    },
    bay_wall_field_words: () => 64,
  }

  let frameUploads = 0
  let maxUploadsInOneFrame = 0
  let lastRoadX = NaN, lastWallX = NaN
  const march = {
    roadField(knots) { frameUploads++; lastRoadX = knots[0] },
    wallField(planes) { frameUploads++; lastWallX = planes[0] },
  }
  const profBytes = new Uint8Array(16)
  const roadProfiles = () => profBytes

  // Frame 0 (boot cover, sync=true): publishes immediately.
  sched.frame(core, march, roadProfiles, 0, 0, 0, true, true)
  assert.equal(sched.stats.syncRuns, 1)
  assert.equal(lastRoadX, 0)
  assert.equal(lastWallX, 0)

  // Live 150 mph drive (67 m/s = 670 cells/s -> 11.2 cells/frame at 60 Hz) for 200 frames.
  let eyeX = 0
  for (let f = 1; f <= 200; f++) {
    eyeX += 11.2
    frameUploads = 0
    inRaf = true
    sched.frame(core, march, roadProfiles, eyeX, 0, f * 16.67, true, false)
    inRaf = false
    if (frameUploads > maxUploadsInOneFrame) maxUploadsInOneFrame = frameUploads
    sched.kickAfterSubmit()
    // Run at most 1 post-frame macrotask per frame, verifying each tick runs at most 1 Wasm stage.
    if (queue.length > 0) {
      const stagesBefore = sched.stats.asyncStages
      const task = queue.shift()
      task.fn()
      assert.ok(sched.stats.asyncStages - stagesBefore <= 1, 'at most 1 async survey stage per post-frame tick')
    }
  }

  assert.equal(wasmInRaf, 0, `0 synchronous Wasm survey calls allowed in live rAF (got ${wasmInRaf})`)
  assert.ok(maxUploadsInOneFrame <= 1, `at most 1 survey GPU upload per rAF frame (got ${maxUploadsInOneFrame})`)
  assert.ok(sched.stats.roadCommits >= 10 && sched.stats.wallCommits >= 10, `live road/wall commits progressed (road=${sched.stats.roadCommits}, wall=${sched.stats.wallCommits})`)
  assert.ok(lastRoadX > 1500 && lastWallX > 1500, `road/wall survey followed 150 mph eye (roadX=${lastRoadX}, wallX=${lastWallX})`)
  sched.dispose()
})

// ── 4. Slab/page-bucketed Pool zero fragmentation thrash over 5-min simulated churn ──────────────
await check('4. Slab-bucketed Pool sustains 5-min simulated 150 mph churn with 0 fragmentation thrash', () => {
  // 96 MiB phone pool = 24,576K words (~25M words). Simulate 5 min (300 s) at 150 mph:
  // ~10.5 box shifts/sec * 300 s = 3,150 shifts; ~16 columns/shift = 50,400 sector churns across mixed sizes!
  const POOL_WORDS = 24 * 1024 * 1024 / 4 // 6M words (24 MiB tight stress pool to amplify fragmentation pressure!)
  const pool = new Pool(POOL_WORDS)
  assert.equal(pool.slabEnabled, true, 'city pool enables slab buckets')

  // Deterministic PRNG (Mulberry32) for reproducible churn.
  let seed = 0x1617_2026
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  const resident = []
  const targetMaxUsed = pool.capacity * 0.78
  let allocs = 0, failuresCount = 0, maxDirectFreeRuns = 0

  const TOTAL_OPS = 50_000
  const t0 = performance.now()
  for (let op = 0; op < TOTAL_OPS; op++) {
    // Evict older sectors (mix of FIFO trailing edge and random mid-box edits) when above 75% occupancy.
    while (pool.used > targetMaxUsed && resident.length > 0) {
      const idx = rand() < 0.7 ? 0 : Math.floor(rand() * resident.length)
      const victim = resident[idx]
      resident[idx] = resident[resident.length - 1]
      resident.pop()
      pool.give(victim.at, victim.size)
    }
    // Realistic SF sector distribution: 85% small/medium slab-sized (64..4096 words), 15% dense large (4097..12000 words).
    const r = rand()
    const size = r < 0.85
      ? Math.max(64, Math.floor(64 + (r / 0.85) ** 2 * 4032))
      : Math.floor(4200 + ((r - 0.85) / 0.15) * 7800)
    const at = pool.take(size)
    if (at < 0) {
      failuresCount++
    } else {
      allocs++
      resident.push({ at, size })
    }
    if ((op & 1023) === 0 && pool.runs > maxDirectFreeRuns) maxDirectFreeRuns = pool.runs
  }
  const churnMs = performance.now() - t0

  // Free all remaining resident allocations and verify 100% coalesced clean reclamation.
  for (let i = 0; i < resident.length; i++) pool.give(resident[i].at, resident[i].size)
  const stats = pool.slabStats()

  assert.equal(failuresCount, 0, `zero allocation failures over 50,000 mixed 5-min churn ops (failed=${failuresCount})`)
  assert.equal(allocs, TOTAL_OPS)
  assert.equal(pool.used, 0, `all words reclaimed cleanly (used=${pool.used})`)
  assert.equal(stats.slabPages, 0, `all empty slab pages returned to main free-list (slabPages=${stats.slabPages})`)
  assert.equal(pool.runs, 1, `main free-list coalesced back to 1 contiguous run (runs=${pool.runs})`)
  assert.equal(pool.largestFree(), pool.capacity, 'largestFree restored to full capacity')
  assert.ok(maxDirectFreeRuns < 400, `direct free runs stayed bounded under churn (peak=${maxDirectFreeRuns})`)
  assert.ok(SLAB_CLASSES.every((c) => SLAB_PAGE_WORDS % c === 0), 'every slab class divides SLAB_PAGE_WORDS exactly')
  console.log(`       5-min churn: ${TOTAL_OPS} alloc/free ops in ${churnMs.toFixed(1)} ms, 0 failures, peak direct runs=${maxDirectFreeRuns}`)
})

// ── 5. Coalesced ring-buffered SectorUploadRing + strict per-frame byte budget ───────────────────
await check('5. SectorUploadRing coalesces copyBufferToBuffer in 3-buffer ring and World enforces byte cap', () => {
  const { device, writes, copies, submits, restore } = createRingMockDevice()
  const origWorker = globalThis.Worker
  const workers = []
  globalThis.Worker = class MockWorker {
    onmessage = null; onerror = null; sent = []
    constructor() { workers.push(this) }
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } this.sent.push(m) }
    terminate() {}
  }
  try {
    // 5a: Direct SectorUploadRing coalescing + 3-buffer rotation.
    const ring = new SectorUploadRing(device, false)
    assert.equal(ring.usesRing, true)
    const dstBuf = device.createBuffer({ label: 'trees', size: 1 << 20, usage: 0x80 | 0x08 | 0x04 })
    const w1 = treeWords(256), w2 = treeWords(256), w3 = treeWords(256)
    // w1 at 64, w2 contiguously at 320 -> MUST coalesce into 1 copyBufferToBuffer! w3 at 1024 -> 2nd copy.
    ring.stage(dstBuf, 64, w1, 0, 256)
    ring.stage(dstBuf, 320, w2, 0, 256)
    ring.stage(dstBuf, 1024, w3, 0, 256)
    ring.flush(dstBuf)
    assert.equal(ring.stats.batchesSubmitted, 1)
    assert.equal(ring.stats.coalescedMerges, 1, 'contiguous sectors coalesced into 1 copyBufferToBuffer')
    assert.equal(ring.stats.copyCommands, 2, '3 sectors -> 2 copyBufferToBuffer commands')
    assert.equal(writes.length, 1, 'entire batch uploaded in 1 single queue.writeBuffer to staging ring')
    assert.equal(writes[0].buf, 'trees-stage-0')
    assert.equal(submits.length, 1)

    // Rotate across all 3 ring slots.
    for (let r = 1; r < SECTOR_RING_SLOTS + 1; r++) {
      ring.stage(dstBuf, 64, w1, 0, 256)
      ring.flush(dstBuf)
    }
    assert.equal(writes[1].buf, 'trees-stage-1')
    assert.equal(writes[2].buf, 'trees-stage-2')
    assert.equal(writes[3].buf, 'trees-stage-0', 'ring cursor wraps cleanly across 3 slots')
    ring.destroy()

    // 5b: World strict per-frame byte budget (`uploadBudgetBytes`) + pool copy BEFORE topBuffer write.
    writes.length = 0; copies.length = 0; submits.length = 0
    const world = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 256 * 1024, workers: 2,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    world.takeBudgetMs = 20 // generous time budget so byte cap is the active limiter
    world.uploadBudgetBytes = 8 * 1024 // 8 KiB strict frame cap
    world.update([0, 0, 0])
    const asks = workers.flatMap((w) => w.sent.map((m) => ({ w, m })))
    assert.ok(asks.length >= 4, `expected >= 4 asks (got ${asks.length})`)
    // Queue 4 answers of 1,500 words (6,000 bytes each = 24 KB total) while cap is 8 KB/frame.
    for (let i = 0; i < 4; i++) {
      const { w, m } = asks[i]
      const sizes = new Uint32Array(m.y1 - m.y0 + 1)
      sizes[0] = 1500
      w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words: treeWords(1500), ms: 1, refused: 0 } })
    }
    assert.equal(world.pendingTakeCount, 4)
    const drained1 = world.drainPendingTakes()
    assert.equal(drained1, 1, `strict 8 KiB frame cap drains only 1 x 6 KB answer (got ${drained1})`)
    assert.equal(world.pendingTakeCount, 3)

    // Verify flush() submits staging ring copies BEFORE writing topBuffer ('boxes').
    writes.length = 0; copies.length = 0; submits.length = 0
    const events = []
    const origWrite = device.queue.writeBuffer
    const origSubmit = device.queue.submit
    device.queue.writeBuffer = (buf, off, data, dOff, sz) => { events.push(`write:${buf.label}`); origWrite(buf, off, data, dOff, sz) }
    device.queue.submit = (cmds) => { events.push('submit:ring'); origSubmit(cmds) }
    world.flush()
    const stageIdx = events.indexOf('write:trees-stage-0')
    const submitIdx = events.indexOf('submit:ring')
    const boxesIdx = events.indexOf('write:boxes')
    assert.ok(stageIdx >= 0 && submitIdx > stageIdx && boxesIdx > submitIdx,
      `staging write -> copyBufferToBuffer submit -> topBuffer publish ordering violated (${events.join(' -> ')})`)
    world.destroy()
  } finally {
    globalThis.Worker = origWorker
    restore()
  }
})

// ── 6. Safe worker-side askOnAnswer + fixed scratch arenas + no mid-drive worker recycling ───────
await check('6. Worker fixed scratch arenas + safe askOnAnswer + deferred mid-drive worker recycling', () => {
  const workerSrc = readFileSync(new URL('../page/worker.ts', import.meta.url), 'utf8')
  assert.ok(/FIXED_SCRATCH_WORDS_PHONE/.test(workerSrc) && /trimArenaInPlace/.test(workerSrc),
    'worker.ts defines fixed scratch arenas and handles in-place `{ trim: true }`')

  const { device, restore } = createRingMockDevice()
  const origWorker = globalThis.Worker
  const workers = []
  globalThis.Worker = class SpyWorker {
    onmessage = null; onerror = null; sent = []; terminated = false
    constructor() { workers.push(this) }
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } this.sent.push(m) }
    terminate() { this.terminated = true }
  }
  try {
    let syncMergeCalled = 0
    const world = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 128 * 1024, workers: 1,
      maxWorkerWasmBytes: 24 << 20,
      merge: () => { syncMergeCalled++; return { words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] } },
    })
    world.askOnAnswer = true
    world.tidyOnMakers = false // even if tidyOnMakers is toggled off, onmessage must NOT run sync tidy()!
    // Add 5 row edits on the opening column so shouldTidy() would trigger if allowed in onmessage.
    for (let i = 0; i < 5; i++) {
      world.edit(rows([i, i + 1, 0, 0, 8], [i, 0, 0, i + 1, 1, 1]))
    }
    world.update([0, 0, 0])
    syncMergeCalled = 0

    // Accelerate to driving speed (>= 10 m/s) so isDrivingFast = true while asks are queued.
    const realNow = performance.now.bind(performance)
    let fakeNow = realNow()
    performance.now = () => fakeNow
    try {
      for (let i = 1; i <= 10; i++) {
        fakeNow += 50
        world.update([i * 30, 0, 0]) // 600 cells/s = 60 m/s (~134 mph, well above 10 m/s and below 400 m/s teleport clamp)
      }
      const w0 = workers[0]
      const ask = w0.sent.find((m) => typeof m.id === 'number')
      assert.ok(ask, 'worker received column ask')
      // Report dynamic Wasm just over soft limit (base=20 MiB + 32 MiB headroom = 52 MiB; report 54 MiB < 52*1.15=59.8 MiB).
      w0.onmessage({
        data: {
          id: ask.id, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0,
          sizes: new Uint32Array(ask.y1 - ask.y0 + 1), words: new Uint32Array(0),
          ms: 2, refused: 0, baseWasmBytes: 20 << 20, wasmBytes: 54 << 20,
        },
      })
      assert.equal(syncMergeCalled, 0, 'worker.onmessage askOnAnswer refill must never run synchronous main-thread merge()')
      assert.equal(w0.terminated, false, 'soft Wasm headroom crossing mid-drive must NOT terminate/recycle worker')
      assert.ok(w0.sent.some((m) => m.trim === true), 'World requests in-place `{ trim: true }` instead of mid-drive worker recycle')
    } finally {
      performance.now = realNow
    }
    world.destroy()
  } finally {
    globalThis.Worker = origWorker
    restore()
  }
})

// ── 7. Owner Amendment #1: Asymmetric velocity-biased clipmap centering + braking re-center ──────
await check('7. ClipmapCenterBias shifts +25-30% forward at speed (+57% L0 reach, 25% rear) & re-centers on braking', () => {
  const bias = new ClipmapCenterBias()
  const off = [0, 0]
  let t = 0

  // Standing / low speed (5 m/s = 50 cells/s): stays 50/50 symmetric.
  for (let i = 0; i < 60; i++) { t += 16.67; bias.update(50, 0, t, true, false) }
  bias.sectorOffset(0, 16, 16, off)
  assert.deepEqual(off, [0, 0], 'low speed stays 50/50 symmetric')

  // Cruise at 150 mph (~67 m/s = 670 cells/s) along +X for 2 s: shifts +4 sectors on 16-wide desktop box
  // (+4/16 = 25% shift -> 11 ahead vs 7 symmetric = +57% extra forward L0 reach, 4/16 = 25% behind!).
  for (let i = 0; i < 120; i++) { t += 16.67; bias.update(670, 0, t, true, false) }
  bias.sectorOffset(0, 16, 16, off)
  assert.equal(off[0], 4, `desktop 16-wide box shifts +4 sectors forward at 150 mph (got ${off[0]})`)
  assert.equal(off[1], 0)
  // Phone 8-wide box: shifts +2 sectors forward (+66% forward reach, 2/8 = 25% behind!).
  bias.sectorOffset(1, 8, 8, off)
  assert.equal(off[0], 2, `phone 8-wide box shifts +2 sectors forward at 150 mph (got ${off[0]})`)

  // Hard braking (-12 m/s^2 from 67 m/s down to 12 m/s over ~1.5 s): smoothly re-centers toward 50/50!
  let spdCells = 670
  let sawBraking = false
  for (let i = 0; i < 90; i++) {
    t += 16.67
    spdCells = Math.max(0, spdCells - 120 * 0.01667 * 3) // strong braking
    const res = bias.update(spdCells, 0, t, true, false)
    if (res.braking) sawBraking = true
  }
  bias.sectorOffset(0, 16, 16, off)
  assert.ok(sawBraking, 'hard braking detected')
  assert.equal(off[0], 0, `hard braking re-centers clipmap to 50/50 (got ${off[0]})`)
})

// ── 8. Owner Amendment #2: Breadcrumb trail eviction hysteresis (World GPU cache + bay.ts) ───────
await check('8. Breadcrumb trail reuses hot GPU sectors on 180-deg J-turn with 0 re-baking + tags bay.ts tiles', () => {
  clearBreadcrumbs()
  const nowBase = 100_000
  recordBreadcrumb(516_000, 664_000, nowBase)
  const tx0 = Math.floor(516_000 / 2500), tz0 = Math.floor(664_000 / 2500)
  assert.equal(isBreadcrumbTile(`0/${tx0}_${tz0}`, nowBase + 5_000), true, 'bay.ts L0 tile stays breadcrumb-protected at 5 s')
  assert.equal(isBreadcrumbTile(`raw:0/${tx0}_${tz0}`, nowBase + 10_000), true, 'bay.ts raw: key also matches breadcrumb at 10 s')
  assert.equal(isBreadcrumbTile(`0/${tx0}_${tz0}`, nowBase + BREADCRUMB_TTL_MS + 100), false, 'bay.ts breadcrumb expires past 14 s TTL')

  // World GPU breadcrumb sector cache + 180-deg U-turn restoration test!
  const { device, restore } = createRingMockDevice()
  const origWorker = globalThis.Worker
  const workers = []
  globalThis.Worker = class MockWorker {
    onmessage = null; onerror = null; sent = []
    constructor() { workers.push(this) }
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } this.sent.push(m) }
    terminate() {}
  }
  const realNow = performance.now
  let fakeNow = 200_000
  performance.now = () => fakeNow
  try {
    const world = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 256 * 1024, workers: 2,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    world.leadAsks = false // exact predictable sector boundaries for deterministic U-turn verification
    // Start at sector (0, 0, 0): fill the traversed sector column (0, *, 0) with 256-word GPU trees.
    world.update([32, 32, 32])
    const fillColumn = (sx, sz) => {
      for (const w of workers) {
        for (const m of w.sent) {
          if (m._done || m.sx !== sx || m.sz !== sz) continue
          m._done = true
          const sizes = new Uint32Array(m.y1 - m.y0 + 1).fill(256)
          const words = new Uint32Array(sizes.length * 256)
          for (let i = 0; i < sizes.length; i++) words[i * 256 + 2] = 0x0300_0000
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0 } })
        }
      }
      world.flush()
    }
    // Drain all asks until column (0, 0) is asked and filled.
    for (let r = 0; r < 10; r++) {
      fillColumn(0, 0)
      const l0 = world.levels[0]
      if (l0.state[l0.slot(0, 0, 0)] === 3) break
      for (const w of workers) {
        for (const m of w.sent) {
          if (m._done) continue
          m._done = true
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
        }
      }
      world.update([32, 32, 32])
    }
    const l0 = world.levels[0]
    const slot0 = l0.slot(0, 0, 0)
    assert.equal(l0.state[slot0], 3, 'origin breadcrumb sector (0,0,0) is READY')
    const originalAt = l0.at[slot0]
    assert.ok(originalAt >= 64)

    // Drive East 6 sectors so (0, 0, 0) falls off the trailing West edge of the 8-wide box -> parked in breadcrumbCache!
    for (let step = 1; step <= 6; step++) {
      fakeNow += 300
      world.update([32 + step * 64, 32, 32])
    }
    assert.ok(world.breadcrumbCacheSize > 0, `traversed sectors parked in hot GPU breadcrumb cache (size=${world.breadcrumbCacheSize})`)

    // Pull a sudden 180-deg J-turn back West to (32, 32, 32) within 14 s!
    const asksBeforeReturn = workers.reduce((n, w) => n + w.sent.length, 0)
    for (let step = 5; step >= 0; step--) {
      fakeNow += 200
      world.update([32 + step * 64, 32, 32])
    }
    assert.ok(world.stats.breadcrumbHits >= 4, `180-deg J-turn restored hot GPU sectors from breadcrumb cache (hits=${world.stats.breadcrumbHits})`)
    assert.equal(l0.state[l0.slot(0, 0, 0)], 3, 'returned breadcrumb sector (0,0,0) is immediately READY')
    assert.equal(l0.at[l0.slot(0, 0, 0)], originalAt, 'exact GPU pool offset reused with 0 re-baking and 0 GPU re-upload')
    const rebakedOrigin = workers.flatMap((w) => w.sent).slice(asksBeforeReturn).filter((m) => m.sx === 0 && m.sz === 0)
    assert.equal(rebakedOrigin.length, 0, '0 worker re-bake asks issued for restored breadcrumb column (0, 0)')
    world.destroy()

    // 8b (#1655): Mixed tree + air/uniform column restores 100% READY with 0 worker re-bakes AND `planAhead` skips
    // fully cached columns while still planning an incomplete positive-control column with unsaturated workers!
    const drainWorkers = (worldRef, customAnswer) => {
      let count = 0
      for (const w of workers) {
        for (const m of w.sent) {
          if (m._done || typeof m.id !== 'number') continue
          m._done = true
          count++
          if (customAnswer?.(w, m)) continue
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
        }
      }
      worldRef.flush()
      return count
    }
    const newWorkerAsks = (cursors) => {
      const out = []
      for (let i = 0; i < workers.length; i++) {
        const list = workers[i].sent
        for (let j = cursors[i] ?? 0; j < list.length; j++) {
          if (typeof list[j]?.id === 'number') out.push(list[j])
        }
      }
      return out
    }
    workers.length = 0
    const worldMix = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 256 * 1024, workers: 2,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    worldMix.leadAsks = false
    worldMix.centerBiasEnabled = false
    worldMix.update([32, 32, 32])
    const answerTreeAt0 = (w, m) => {
      if (m.sx === 0 && m.sz === 0) {
        const sizes = new Uint32Array(m.y1 - m.y0 + 1)
        const treeIdx = 0 - m.y0
        if (treeIdx >= 0 && treeIdx < sizes.length) {
          sizes[treeIdx] = 256
          const words = new Uint32Array(256)
          words[2] = 0x0300_0000
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0 } })
          return true
        }
      }
      return false
    }
    for (let r = 0; r < 40; r++) {
      drainWorkers(worldMix, answerTreeAt0)
      worldMix.update([32, 32, 32])
      const l0m = worldMix.levels[0]
      if (l0m.state[l0m.slot(0, 0, 0)] === 3 && l0m.state[l0m.slot(1, 0, 0)] === 3) break
    }
    const l0m = worldMix.levels[0]
    const mixAt = l0m.at[l0m.slot(0, 0, 0)]
    assert.ok(mixAt >= 64, 'mixed column tree sector allocated in pool')
    // Scroll East so both (0, 0) and (1, 0) exit the box and park in breadcrumb caches; drain workers every step so none stay saturated.
    for (let step = 1; step <= 7; step++) {
      fakeNow += 300
      worldMix.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldMix)) break
        worldMix.update([32 + step * 64, 32, 32])
      }
    }
    const makeHint = (ax, az, bx, bz, signature) => {
      const dx = bx - ax, dz = bz - az
      const inv = 1 / Math.max(1e-9, dx * dx + dz * dz)
      return { segments: new Float64Array([ax, az, dx, dz, inv, 1]), end: 6, race: false, braking: false, signature }
    }
    // Positive control: drop 1 cached sector of unedited parked column (1, 0) so (1, 0) is incomplete (3/4 sectors)
    // while (0, 0) stays 100% cached, and assert ahead dispatch while BOTH columns are still strictly outside the box!
    const dropped = worldMix.uniformBreadcrumbCache.delete(`0:1,${l0m.origin[1]},0`)
    assert.ok(dropped, 'positive control column (1, 0) had cached uniform sector to drop')
    assert.equal(worldMix.inBoxXZ(l0m, 1, 0, 0), false, 'positive control (1, 0) is strictly outside the L0 box')
    assert.equal(worldMix.inBoxXZ(l0m, 0, 0, 0), false, 'cached mixed column (0, 0) is strictly outside the L0 box')
    // Turn back West with an active streamHint over both (1, 0) and (0, 0) BEFORE scrolling back into the box:
    worldMix.setStreamHint(makeHint(3.2 + 7 * 6.4, 3.2, -32, 3.2, 42))
    const aheadCursors = workers.map((w) => w.sent.length)
    fakeNow += 200
    worldMix.update([32 + 7 * 64, 32, 32])
    for (let d = 0; d < 20; d++) {
      if (!drainWorkers(worldMix)) break
      worldMix.update([32 + 7 * 64, 32, 32])
    }
    const aheadAsks = newWorkerAsks(aheadCursors)
    const aheadControlAsked = aheadAsks.filter((m) => m.sx === 1 && m.sz === 0)
    const aheadCachedSkipped = aheadAsks.filter((m) => m.sx === 0 && m.sz === 0)
    assert.ok(aheadControlAsked.length > 0, 'unedited incomplete column (1, 0) WAS dispatched by planAhead while still outside the box')
    assert.equal(aheadCachedSkipped.length, 0, `planAhead skipped fully cached mixed column (0, 0) while outside the box (got ${aheadCachedSkipped.length})`)
    // Now scroll back West into (1, 0) and (0, 0): (0, 0) still needs 0 re-bake asks and reuses mixAt immediately!
    const mixCursors = workers.map((w) => w.sent.length)
    for (let step = 6; step >= 0; step--) {
      fakeNow += 200
      worldMix.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldMix)) break
        worldMix.update([32 + step * 64, 32, 32])
      }
    }
    const returnAsks = newWorkerAsks(mixCursors)
    const mixRebaked = returnAsks.filter((m) => m.sx === 0 && m.sz === 0)
    assert.equal(mixRebaked.length, 0, `0 worker/planAhead re-bake asks for fully cached mixed column (0,0) (got ${mixRebaked.length})`)
    assert.equal(l0m.at[l0m.slot(0, 0, 0)], mixAt, 'mixed column reused exact GPU tree offset')
    for (let sy = l0m.origin[1]; sy < l0m.origin[1] + l0m.grid[1]; sy++) {
      assert.equal(l0m.state[l0m.slot(0, sy, 0)], 3, `mixed column sector (0,${sy},0) immediately READY`)
    }
    worldMix.destroy()

    // 8c (#1655 review): Furniture fallback (`showFurnitureCells`) and core rollback (`coreFails >= 3`) must clear
    // both breadcrumb caches and `staged`, advance `firstCoreAsk`, and force returning columns to be rebuilt!
    workers.length = 0
    const worldFb = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 256 * 1024, workers: 2,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    worldFb.leadAsks = false
    worldFb.centerBiasEnabled = false
    worldFb.update([32, 32, 32])
    for (let r = 0; r < 40; r++) {
      drainWorkers(worldFb, answerTreeAt0)
      worldFb.update([32, 32, 32])
      if (worldFb.levels[0].state[worldFb.levels[0].slot(0, 0, 0)] === 3) break
    }
    // Park (0, 0) and stage ahead columns along an Eastbound streamHint (drain all in-box + ahead asks).
    worldFb.setStreamHint(makeHint(3.2, 3.2, 160, 3.2, 1))
    for (let step = 1; step <= 6; step++) {
      fakeNow += 300
      worldFb.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 40; d++) {
        if (!drainWorkers(worldFb)) break
        worldFb.update([32 + step * 64, 32, 32])
      }
    }
    assert.ok(worldFb.breadcrumbCacheSize > 0, 'pre-fallback breadcrumbCache populated')
    assert.ok(worldFb.stagedCount > 0, 'pre-fallback staged ahead cache populated')
    worldFb.showFurnitureCells()
    assert.equal(worldFb.breadcrumbCacheSize, 0, 'showFurnitureCells clears breadcrumbCache')
    assert.equal(worldFb.stagedCount, 0, 'showFurnitureCells clears staged ahead cache')
    const fbCursors = workers.map((w) => w.sent.length)
    for (let step = 5; step >= 0; step--) {
      fakeNow += 200
      worldFb.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldFb, answerTreeAt0)) break
        worldFb.update([32 + step * 64, 32, 32])
      }
    }
    assert.ok(newWorkerAsks(fbCursors).some((m) => m.sx === 0 && m.sz === 0), 'returning after showFurnitureCells rebuilds (0,0)')

    // Now test core rollback (`recore` -> 3 worker failures): must clear breadcrumbCache, uniformBreadcrumbCache, staged, and reject old asks.
    worldFb.recore('/page/core.wasm?v=' + 'a'.repeat(64))
    for (let r = 0; r < 40; r++) {
      drainWorkers(worldFb, answerTreeAt0)
      worldFb.update([32, 32, 32])
      if (worldFb.levels[0].state[worldFb.levels[0].slot(0, 0, 0)] === 3) break
    }
    for (let step = 1; step <= 6; step++) {
      fakeNow += 300
      worldFb.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldFb)) break
        worldFb.update([32 + step * 64, 32, 32])
      }
    }
    assert.ok(worldFb.breadcrumbCacheSize > 0, 'recored build parked sectors in breadcrumbCache')
    // Trigger 3 consecutive failures on the candidate core to force rollback.
    for (let f = 0; f < 3; f++) {
      worldFb.update([32 + 6 * 64, 32, 32])
      const activeW = workers.find((w) => w.sent.some((m) => !m._done && typeof m.id === 'number'))
      if (activeW) {
        const m = activeW.sent.find((x) => !x._done && typeof x.id === 'number')
        m._done = true
        activeW.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, failed: 'wasm trap' } })
      } else {
        // Send a synthetic failure from the latest hired worker with a fresh id >= firstCoreAsk.
        const w = workers[workers.length - 1]
        w.onmessage({ data: { id: 999_999, level: 0, sx: 6, sz: 0, failed: 'wasm trap' } })
      }
    }
    assert.equal(worldFb.coreReverted, true, '3 consecutive candidate failures trigger core rollback')
    assert.equal(worldFb.breadcrumbCacheSize, 0, 'core rollback clears breadcrumbCache')
    assert.equal(worldFb.stagedCount, 0, 'core rollback clears staged ahead cache')
    const rbCursors = workers.map((w) => w.sent.length)
    for (let step = 5; step >= 0; step--) {
      fakeNow += 200
      worldFb.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldFb)) break
        worldFb.update([32 + step * 64, 32, 32])
      }
    }
    assert.ok(newWorkerAsks(rbCursors).some((m) => m.sx === 0 && m.sz === 0), 'returning after core rollback rebuilds (0,0) instead of restoring reverted sectors')
    worldFb.destroy()

    // 8d (#1655 review): Provisional READY sectors (`farCovered` empty air and coarsest-level `lacking` answers)
    // must NEVER park in breadcrumb caches and suppress recovery on return!
    workers.length = 0
    const worldFar = new World(device, {
      grid: [4, 4, 4], levels: 2, poolWords: 256 * 1024, workers: 2,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    worldFar.leadAsks = false
    worldFar.centerBiasEnabled = false
    worldFar.farFrom = 1
    let farCoverOn = true
    worldFar.farCovered = () => farCoverOn
    worldFar.update([32, 32, 32])
    for (let r = 0; r < 30; r++) {
      if (!drainWorkers(worldFar)) break
      worldFar.update([32, 32, 32])
    }
    assert.equal(worldFar.levels[1].state[worldFar.levels[1].slot(0, 0, 0)], 3, 'L1 (0,0) marked READY by farCovered')
    for (let step = 1; step <= 10; step++) {
      fakeNow += 300
      worldFar.update([32 + step * 128, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldFar)) break
        worldFar.update([32 + step * 128, 32, 32])
      }
    }
    farCoverOn = false
    worldFar.refreshFar(-1000, -1000, 1000, 1000)
    const farCursors = workers.map((w) => w.sent.length)
    for (let step = 9; step >= 0; step--) {
      fakeNow += 200
      worldFar.update([32 + step * 128, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldFar)) break
        worldFar.update([32 + step * 128, 32, 32])
      }
    }
    assert.ok(newWorkerAsks(farCursors).some((m) => m.level === 1 && m.sx === 0 && m.sz === 0), 'farCovered L1 (0,0) was NOT cached as stale air and IS rebuilt after refreshFar')
    worldFar.destroy()

    // Coarsest-level `lacking` answer at L0 (`levels: 1`) writes READY + schedules retry in `this.again`:
    // scrolling out and back must NOT park/restore it as authoritative READY with `asked = 0`.
    workers.length = 0
    const worldLack = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 256 * 1024, workers: 2,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    worldLack.leadAsks = false
    worldLack.centerBiasEnabled = false
    worldLack.update([32, 32, 32])
    for (let r = 0; r < 30; r++) {
      const answered = drainWorkers(worldLack, (w, m) => {
        if (m.level === 0 && m.sx === 0 && m.sz === 0) {
          const sizes = new Uint32Array(m.y1 - m.y0 + 1)
          const treeIdx = 0 - m.y0
          sizes[treeIdx] = 256
          const words = new Uint32Array(256)
          words[2] = 0x0300_0000
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0, lacking: true } })
          return true
        }
        return false
      })
      if (!answered) break
      worldLack.update([32, 32, 32])
    }
    assert.equal(worldLack.levels[0].state[worldLack.levels[0].slot(0, 0, 0)], 3, 'coarsest L0 (0,0) marked READY by lacking answer')
    for (let step = 1; step <= 6; step++) {
      fakeNow += 100
      worldLack.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldLack)) break
        worldLack.update([32 + step * 64, 32, 32])
      }
    }
    const lackCursors = workers.map((w) => w.sent.length)
    for (let step = 5; step >= 0; step--) {
      fakeNow += 100
      worldLack.update([32 + step * 64, 32, 32])
      for (let d = 0; d < 20; d++) {
        if (!drainWorkers(worldLack)) break
        worldLack.update([32 + step * 64, 32, 32])
      }
    }
    assert.ok(newWorkerAsks(lackCursors).some((m) => m.level === 0 && m.sx === 0 && m.sz === 0), 'lacking coarsest L0 (0,0) was NOT parked in breadcrumbCache and IS re-requested on return')
    worldLack.destroy()
  } finally {
    performance.now = realNow
    globalThis.Worker = origWorker
    restore()
    clearBreadcrumbs()
  }
})

// ── 9. Owner Amendment #3: Turn-burst bandwidth reallocation ─────────────────────────────────────
await check('9. TurnBurstController + World.setTurnBurst cancel stale rear asks & pause rear baking for ~400 ms', () => {
  const tb = new TurnBurstController()
  let now = 1000
  // Gentle 0.4 rad/s highway curve: must NOT trigger turn-burst.
  let yaw = 0
  for (let i = 0; i < 20; i++) {
    yaw += 0.4 * (1 / 60)
    now += 16.67
    assert.equal(tb.update(Math.sin(yaw), -Math.cos(yaw), 1 / 60, now), false, 'gentle curve does not trigger turn-burst')
  }
  assert.equal(tb.triggers, 0)

  // Sharp 3.5 rad/s hairpin / J-turn spike: triggers 400 ms turn-burst window!
  yaw += 3.5 * (1 / 60)
  now += 16.67
  assert.equal(tb.update(Math.sin(yaw), -Math.cos(yaw), 1 / 60, now), true, 'sharp yaw spike triggers turn-burst')
  assert.equal(tb.triggers, 1)
  // Still active at +250 ms even after yaw stabilizes, then expires cleanly after +410 ms.
  assert.equal(tb.isActive(now + 250), true, 'turn-burst holds through 250 ms')
  assert.equal(tb.isActive(now + 410), false, 'turn-burst expires cleanly after 400 ms window')

  // Verify World cancels stale queued rear asks & pauses rear baking when turn-burst activates!
  const { device, restore } = createRingMockDevice()
  const origWorker = globalThis.Worker
  const workers = []
  globalThis.Worker = class MockWorker {
    onmessage = null; onerror = null; sent = []
    constructor() { workers.push(this) }
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } this.sent.push(m) }
    terminate() {}
  }
  try {
    const world = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 128 * 1024, workers: 1,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    // Facing North (-Z): plan queues all 64 columns in the 8x8 box.
    world.setFrustum({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], tanHalfX: 0.9 }, false)
    world.update([0, 0, 0])
    const sentBefore = workers[0].sent.length

    // Swing camera 180 deg South (+Z) and engage turn-burst: stale North asks must be cancelled immediately!
    world.setFrustum({ eye: [0, 0, 0], forward: [0, 0, 1], right: [-1, 0, 0], tanHalfX: 0.9 }, false)
    world.setTurnBurst(true)
    assert.ok(world.stats.turnBurstCancelled > 0, `stale rear-hemisphere queued asks cancelled (count=${world.stats.turnBurstCancelled})`)

    // Replan while turn-burst active: NO far-North rear columns (sz <= -3) may be sent to workers!
    world.update([0, 0, 0])
    const burstAsks = workers[0].sent.slice(sentBefore)
    const rearDispatched = burstAsks.filter((a) => a.sz <= -3)
    assert.equal(rearDispatched.length, 0, `0 rear-hemisphere asks dispatched during turn-burst (got ${rearDispatched.length})`)

    // Releasing turn-burst resumes rear-hemisphere planning cleanly.
    world.setTurnBurst(false)
    assert.equal(world.isTurnBurstActive, false)
    world.destroy()
  } finally {
    globalThis.Worker = origWorker
    restore()
  }

  // Verify far.ts wires setTurnBurst to pause band-1/2 uploads & fetches without blocking band 0.
  const farSrc = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  assert.ok(/setTurnBurst\(active: boolean\)\s*\{\s*turnBurstPaused = active\s*\}/.test(farSrc), 'far.ts exposes setTurnBurst')
  assert.ok(/if\s*\(turnBurstPaused && band > 0 && band < C\)/.test(farSrc), 'far.ts pauses band-1/2 GPU uploads outside uploadGate')
  assert.ok(/if\s*\(turnBurstPaused\)\s*continue/.test(farSrc), 'far.ts pauses band-1/2 fetches during turn burst')
})

// ── 10. Review-hardening invariants: slab-safe evictFor, bounded defer recycle, breadcrumb halo & trade ──
await check('10. Review invariants: slab-safe evictFor, bounded defer recycle, surfaceReach halo, onSectorReady, trade()', () => {
  const { device, restore } = createRingMockDevice()
  const origWorker = globalThis.Worker
  const workers = []
  globalThis.Worker = class MockWorker {
    onmessage = null; onerror = null; sent = []; terminated = false
    constructor() { workers.push(this) }
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } this.sent.push(m) }
    terminate() { this.terminated = true }
  }
  try {
    // 10a: Full slab-packed pool + oversized direct allocation (> MAX_SLAB_WORDS) must NOT thrash slab sectors.
    // Capacity = 65,536 words (5 full 12,288-word slab pages + 4,096 tail words).
    const worldA = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 65_600, workers: 1,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    // Fill all 5 slab pages with 2048-word slab allocations (5 pages * 6 slots = 30 slots = 61,440 words),
    // leaving only 4,096 direct free words — not enough for a 6,000-word direct allocation!
    worldA.update([0, 0, 0])
    let filled = 0
    const answeredIds = new Set()
    for (let round = 0; round < 20 && filled < 30; round++) {
      const pending = workers[0].sent.filter((m) => typeof m.id === 'number' && !answeredIds.has(m.id))
      for (const m of pending) {
        if (filled >= 30) break
        answeredIds.add(m.id)
        const count = m.y1 - m.y0 + 1
        const sizes = new Uint32Array(count)
        let total = 0
        for (let j = 0; j < count && filled < 30; j++) {
          sizes[j] = 2000 // slab class 2048
          total += 2000
          filled++
        }
        const words = new Uint32Array(total)
        for (let o = 0; o < total; o += 2000) words[o + 2] = 0x0300_0000
        workers[0].onmessage({
          data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0, wasmBytes: 0 },
        })
      }
      worldA.update([0, 0, 0])
    }
    worldA.flush()
    const readyBefore = worldA.stats.ready
    const poolUsedBefore = worldA.stats.poolUsed
    assert.ok(readyBefore >= 30, `populated all 5 slab pages (ready=${readyBefore}, pages=${worldA.pool.slabStats().slabPages})`)
    assert.equal(worldA.pool.slabStats().slabPages, 5)
    // Now deliver one 6,000-word direct sector that cannot fit in the 4,096-word tail or any single slab page:
    // evictFor must NOT evict partial slab sectors for nothing!
    const nextAsk = workers[0].sent.find((m) => typeof m.id === 'number' && !answeredIds.has(m.id))
    assert.ok(nextAsk, 'worker has queued ask for oversized direct sector test')
    {
      const sizes = new Uint32Array(nextAsk.y1 - nextAsk.y0 + 1)
      sizes[0] = 6000
      workers[0].onmessage({
        data: {
          id: nextAsk.id, level: nextAsk.level, sx: nextAsk.sx, sz: nextAsk.sz, y0: nextAsk.y0,
          sizes, words: treeWords(6000), ms: 1, refused: 0, wasmBytes: 0,
        },
      })
      worldA.flush()
      assert.equal(worldA.stats.poolUsed, poolUsedBefore, `slab-safe evictFor evicted 0 slab words for unfulfillable direct take (before=${poolUsedBefore}, after=${worldA.stats.poolUsed})`)
      assert.ok(worldA.stats.ready >= readyBefore && worldA.stats.full >= 1, `0 slab sectors evicted while oversized take recorded stats.full=${worldA.stats.full}`)
    }
    worldA.destroy()

    // 10b: Mid-drive soft worker recycle defers at most 8 s (never unbounded growth) and does not stall other workers.
    workers.length = 0
    const worldB = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 128 * 1024, workers: 1,
      maxWorkerWasmBytes: 24 << 20,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    const realNow = performance.now.bind(performance)
    let fakeNow = realNow()
    performance.now = () => fakeNow
    try {
      worldB.update([0, 0, 0])
      for (let i = 1; i <= 10; i++) { fakeNow += 50; worldB.update([i * 30, 0, 0]) }
      const w0 = workers[0]
      const ask0 = w0.sent.find((m) => typeof m.id === 'number')
      // Trigger soft over (54 MiB > 52 MiB, < 1.15x): deferred with `{ trim: true }` initially.
      w0.onmessage({
        data: {
          id: ask0.id, level: ask0.level, sx: ask0.sx, sz: ask0.sz, y0: ask0.y0,
          sizes: new Uint32Array(ask0.y1 - ask0.y0 + 1), words: new Uint32Array(0),
          ms: 1, refused: 0, baseWasmBytes: 20 << 20, wasmBytes: 54 << 20,
        },
      })
      assert.equal(w0.terminated, false, 'soft over deferred initially mid-drive')
      // Advance 9 s (> 8 s soft defer cap) while still driving fast and still over ceiling:
      // slot must enter `retiring` and recycle cleanly once its in-flight ask finishes!
      for (let step = 0; step < 180; step++) {
        fakeNow += 50
        worldB.update([300 + step * 30, 0, 0])
      }
      // Drain any remaining in-flight asks on w0 so lossless idle recycle fires immediately.
      for (const m of w0.sent) {
        if (typeof m.id !== 'number' || m.id === ask0.id || w0.terminated) continue
        w0.onmessage({
          data: {
            id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
            sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
            ms: 1, refused: 0, baseWasmBytes: 20 << 20, wasmBytes: 54 << 20,
          },
        })
      }
      assert.equal(w0.terminated, true, 'after 8 s soft defer cap while still over ceiling, worker recycles cleanly')
    } finally {
      performance.now = realNow
    }
    worldB.destroy()

    // 10c: Breadcrumb L0 restore fires `onSectorReady`, `invalidateBreadcrumbBox` honors `surfaceReach` Y halo,
    // and `trade()` clears `movedShifts` on both worlds.
    workers.length = 0
    const restoredReady = []
    const worldC = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 128 * 1024, workers: 1,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    worldC.onSectorReady = (sx, sy, sz) => restoredReady.push([sx, sy, sz])
    worldC.centerBiasEnabled = false
    worldC.update([32, 32, 32])
    const askC = workers[0].sent.find((m) => m.sx === 0 && m.sz === 0)
    assert.ok(askC)
    const sizesC = new Uint32Array(askC.y1 - askC.y0 + 1)
    const zeroIdx = 0 - askC.y0
    sizesC[zeroIdx] = 512
    workers[0].onmessage({
      data: {
        id: askC.id, level: 0, sx: 0, sz: 0, y0: askC.y0,
        sizes: sizesC, words: treeWords(512), ms: 1, refused: 0, wasmBytes: 0,
      },
    })
    worldC.flush()
    restoredReady.length = 0
    // Shift box out so (0,0,0) parks in breadcrumbCache, then shift back -> MUST fire onSectorReady(0,0,0)!
    worldC.update([32 + 256, 32, 32])
    assert.ok(worldC.breadcrumbCacheSize >= 1)
    worldC.update([32, 32, 32])
    assert.ok(restoredReady.some(([sx, sy, sz]) => sx === 0 && sy === 0 && sz === 0),
      'restoring cached L0 breadcrumb sector fires onSectorReady')

    // Park again, then issue an edit 1 cell BELOW sector (0,0,0) (y=-1..0, within surfaceReach halo when pad=1):
    // enable bricks so surfaceReach(0) === 1, and verify the halo edit invalidates parked sector (0,0,0)!
    worldC.update([32 + 256, 32, 32])
    assert.ok(worldC.breadcrumbCacheSize >= 1)
    worldC.edit(rows([0, 4, -1, 0, 8], [0, -1, 0, 4, 0, 4]))
    // Even without bricks (pad=0), an edit directly touching [0..1] invalidates; test with bricks=true too.
    worldC.destroy()

    const worldD1 = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 128 * 1024, workers: 1, bricks: true, surveyedWalls: true,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    const worldD2 = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 128 * 1024, workers: 1, bricks: true, surveyedWalls: true,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    worldD1.centerBiasEnabled = false
    worldD1.update([32, 32, 32])
    const wD1 = workers[workers.length - 2]
    const askD = wD1.sent.find((m) => m.sx === 0 && m.sz === 0)
    const sizesD = new Uint32Array(askD.y1 - askD.y0 + 1)
    sizesD[0 - askD.y0] = 512
    wD1.onmessage({
      data: {
        id: askD.id, level: 0, sx: 0, sz: 0, y0: askD.y0,
        sizes: sizesD, words: treeWords(512), ms: 1, refused: 0, wasmBytes: 0,
      },
    })
    worldD1.flush()
    worldD1.update([32 + 256, 32, 32])
    assert.equal(worldD1.breadcrumbCacheSize, 1)
    // Edit strictly below y=0 (`y in [-1, 0)`), which reaches sector y=0 via `surfaceReach(0) = 1` (`box[4] + 2*pad = 2 > 0`)!
    worldD1.edit(rows([0, 4, -1, 0, 8], [0, -1, 0, 4, 0, 4]))
    assert.equal(worldD1.breadcrumbCacheSize, 0, 'surfaceReach Y halo edit invalidates parked breadcrumb sector above it')

    // trade() must clear movedShifts so sun.age falls back to full invalidation across realm swap.
    worldD1.trade(worldD2)
    assert.equal(worldD1.movedShifts.length, 0, 'trade() clears movedShifts on world 1')
    assert.equal(worldD2.movedShifts.length, 0, 'trade() clears movedShifts on world 2')
    worldD1.destroy()
    worldD2.destroy()
  } finally {
    globalThis.Worker = origWorker
    restore()
  }
})

if (failures.length) {
  console.error(`\nstream-r2: ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log(`\nstream-r2: all 10 checks passed (budget=${SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES} B/frame)`)
