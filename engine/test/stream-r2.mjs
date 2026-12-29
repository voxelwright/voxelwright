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
import { FINISH_SIDE, ROAD_BASE_WORDS, ROAD_WORDS, roadFieldUpdater } from '../page/road-surface.ts'
import { World } from '../page/world.ts'
import { rows } from '../page/edits.ts'

const failures = []
let checks = 0
const check = async (name, fn) => {
  try {
    await fn()
    checks++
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

await check('Min moon shadows fall back after an edit while finer updates are deferred (#1880)', () => {
  const { device, restore } = createRingMockDevice()
  try {
    const sun = new SunMaps(device, 3, [0, 1, 0], 512)
    const eye = [0, 0, 0]
    for (let i = 0; i < 12; i++) sun.plan(eye, 16, true)
    const centre = level => sun.tileStaticGen(level, 0, 0, 0, 0)
    const adjacent = sun.tileStaticGen(0, 1, 0, 1, 0)
    assert.ok(centre(0) && centre(1) && centre(2) && adjacent)
    sun.spoil({ box: [-1, -1, -1, 1, 1, 1] })
    sun.discardSpoiledBelow(2)
    sun.plan(eye, 0, 2)
    assert.equal(centre(0), 0)
    assert.equal(centre(1), 0)
    assert.ok(centre(2))
    assert.equal(sun.tileStaticGen(0, 1, 0, 1, 0), adjacent)
    sun.plan(eye, 16, true)
    assert.ok(centre(0) && centre(1))
  } finally { restore() }
})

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

await check('A rolled-back road field clears the upper profile and retains the original finish', () => {
  const memory = new WebAssembly.Memory({ initial: 10 })
  const ptr = 32
  const old = new Float32Array(memory.buffer, ptr, ROAD_BASE_WORDS - 1)
  old[0] = 12
  old[ROAD_WORDS - 2] = 42
  old[ROAD_WORDS - 1] = FINISH_SIDE
  old[ROAD_WORDS] = -25
  old[old.length - 1] = 17
  let field
  const sink = { roadField(knots) { field = knots } }
  const read = roadFieldUpdater()
  const core = { memory, bay_road_field: () => ptr, bay_road_epoch: () => 1, bay_road_field_words: () => old.length }
  read(core, sink, 0, 0, 0, true)
  assert.equal(field[ROAD_WORDS - 2], 42)
  assert.equal(field[ROAD_WORDS - 1], 0)
  assert.equal(field[ROAD_WORDS], FINISH_SIDE)
  assert.equal(field[ROAD_WORDS + 1], -25)
  assert.equal(field.at(-1), 17)
  read({ ...core, bay_road_field_words: undefined }, sink, 150, 0, 150, true)
  assert.equal(field[ROAD_WORDS - 1], 0)
  assert.equal(field[ROAD_WORDS], 0)
  read({ memory }, sink, 300, 0, 300, true)
  assert.equal(field[0], -32768)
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
  let finishCalls = 0, roadCalls = 0, wallCalls = 0, farWallCalls = 0
  const roadPtr = 4096, walkPtr = 4096 + (ROAD_WORDS + 16) * 4, wallPtr = 4096 + 80_000 * 4, farWallPtr = 4096 + 81_000 * 4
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
    bay_far_wall_field: (x, z) => {
      if (inRaf) wasmInRaf++
      farWallCalls++
      const f = new Float32Array(mem.buffer, farWallPtr, 64)
      f[0] = x; f[1] = z; f[2] = 80
      return farWallPtr
    },
    bay_far_wall_field_words: () => 64,
  }

  let frameUploads = 0
  let maxUploadsInOneFrame = 0
  let lastRoadX = NaN, lastWallX = NaN, lastFarWallX = NaN
  const march = {
    roadField(knots) { frameUploads++; lastRoadX = knots[0] },
    wallField(planes) { frameUploads++; lastWallX = planes[0] },
    farWallField(planes) { frameUploads++; lastFarWallX = planes[0] },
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
  assert.ok(sched.stats.roadCommits >= 10 && sched.stats.wallCommits >= 10 && sched.stats.farWallCommits >= 3, `live road/wall/farWall commits progressed (road=${sched.stats.roadCommits}, wall=${sched.stats.wallCommits}, far=${sched.stats.farWallCommits})`)
  assert.ok(lastRoadX > 1500 && lastWallX > 1500 && lastFarWallX > 1500, `road/wall/farWall survey followed 150 mph eye (roadX=${lastRoadX}, wallX=${lastWallX}, farX=${lastFarWallX})`)
  assert.ok(farWallCalls < wallCalls, `far wall refreshes less often than near wall (far=${farWallCalls}, near=${wallCalls})`)
  sched.dispose()
})

await check('3b. A survey that comes between two stages is drawn in every field, with the eye at rest', () => {
  const queue = []
  const sched = createSurveyScheduler((fn) => { queue.push(fn); return queue.length }, () => {})
  const memory = new WebAssembly.Memory({ initial: 16 })
  let epoch = 1, finish = 0, profile = new Uint8Array(16)
  const seen = { road: 0, wall: 0, far: 0 }, asked = { road: 0, wall: 0, far: 0 }
  const field = (name, words) => () => {
    asked[name]++
    new Float32Array(memory.buffer, 4096, words).fill(epoch).fill(0, words - 1)
    return 4096
  }
  const core = {
    memory,
    bay_road_epoch: () => epoch,
    bay_marks_room: () => 64,
    bay_road_finish: () => { finish++; epoch++; return 1 },
    bay_road_field: field('road', ROAD_WORDS + 1), bay_road_field_words: () => ROAD_WORDS + 1,
    bay_wall_field: field('wall', 64), bay_wall_field_words: () => 64,
    bay_far_wall_field: field('far', 64), bay_far_wall_field_words: () => 64,
  }
  const march = {
    roadField(knots) { seen.road = knots[0] },
    wallField(planes) { seen.wall = planes[0] },
    farWallField(planes) { seen.far = planes[0] },
  }
  let now = 0
  const frame = (x = 0, sync = false) => { sched.frame(core, march, () => profile, x, 0, now += 16, true, sync); sched.kickAfterSubmit() }
  frame(0, true)
  // Whichever stage it comes after: each field ends as the last survey has it.
  for (let after = 1; after <= 3; after++) {
    epoch++
    frame()
    for (let i = 0; i < after; i++) queue.shift()?.()
    epoch++
    queue.shift()?.() // (The next stage, before a frame has seen it.)
    for (let i = 0; i < 20; i++) { frame(); queue.shift()?.() }
    assert.deepEqual(seen, { road: epoch, wall: epoch, far: epoch }, `the survey came after stage ${after}`)
  }
  // A finish is the road's alone: the walls are not made again for it.
  const before = { ...asked }, finishes = finish
  profile = new Uint8Array(32)
  for (let i = 1; i <= 20; i++) { frame(110); queue.shift()?.() }
  assert.equal(finish, finishes + 1)
  assert.ok(asked.road > before.road, 'the road is made again')
  assert.deepEqual([asked.wall, asked.far], [before.wall, before.far], 'the walls are not')
  sched.dispose()
})

// ── 4. Coalesced ring-buffered SectorUploadRing ──────────────────────────────────────────────────
await check('4. SectorUploadRing coalesces copyBufferToBuffer in 3-buffer ring', () => {
  const { device, writes, submits, restore } = createRingMockDevice()
  try {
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
  } finally {
    restore()
  }
})

// ── 5. Safe worker-side askOnAnswer + fixed scratch arenas + no mid-drive worker recycling ───────
await check('5. Worker fixed scratch arenas + safe askOnAnswer + deferred mid-drive worker recycling', () => {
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

// ── 7. Owner Amendment #2: Breadcrumb trail eviction hysteresis (bay.ts tiles + World trail) ────
await check('7. Breadcrumb trail tags bay.ts tiles and traversed World columns with 14 s TTL', () => {
  clearBreadcrumbs()
  const nowBase = 100_000
  recordBreadcrumb(516_000, 664_000, nowBase)
  const tx0 = Math.floor(516_000 / 2500), tz0 = Math.floor(664_000 / 2500)
  assert.equal(isBreadcrumbTile(`0/${tx0}_${tz0}`, nowBase + 5_000), true, 'bay.ts L0 tile stays breadcrumb-protected at 5 s')
  assert.equal(isBreadcrumbTile(`raw:0/${tx0}_${tz0}`, nowBase + 10_000), true, 'bay.ts raw: key also matches breadcrumb at 10 s')
  assert.equal(isBreadcrumbTile(`0/${tx0}_${tz0}`, nowBase + BREADCRUMB_TTL_MS + 100), false, 'bay.ts breadcrumb expires past 14 s TTL')

  const { device, restore } = createRingMockDevice()
  const origWorker = globalThis.Worker
  globalThis.Worker = class MockWorker {
    onmessage = null; onerror = null; sent = []
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } this.sent.push(m) }
    terminate() {}
  }
  const realNow = performance.now
  let fakeNow = 200_000
  performance.now = () => fakeNow
  try {
    const world = new World(device, {
      grid: [8, 4, 8], levels: 1, poolWords: 256 * 1024, workers: 1,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    world.update([32, 32, 32])
    assert.equal(world.isBreadcrumbColumn(0, 0, 0, fakeNow + 5_000), true, 'traversed L0 column stays breadcrumb-tagged at 5 s')
    assert.equal(world.isBreadcrumbColumn(0, 0, 0, fakeNow + BREADCRUMB_TTL_MS + 100), false, 'World breadcrumb expires past 14 s TTL')
    world.destroy()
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

// ── 9. Review-hardening invariants: bounded defer recycle & trade() ──────────────────────────
await check('9. Review invariants: bounded defer recycle and trade() clears movedShifts', () => {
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
    // 9a: Mid-drive soft worker recycle defers at most 8 s (never unbounded growth) and does not stall other workers.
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

    // 9b: trade() must clear movedShifts so sun.age falls back to full invalidation across realm swap.
    const worldD1 = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 128 * 1024, workers: 1, bricks: true, surveyedWalls: true,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    const worldD2 = new World(device, {
      grid: [4, 4, 4], levels: 1, poolWords: 128 * 1024, workers: 1, bricks: true, surveyedWalls: true,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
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
console.log(`\nstream-r2: all ${checks} checks passed (budget=${SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES} B/frame)`)
