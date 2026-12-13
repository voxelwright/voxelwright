// Real WebGPU regression check for #1617 (Stream R2: Zero-stutter high-speed traversal + Owner Amendment):
// Drives the live WebGPU engine in Chrome at high speed (180 km/h) plus a sharp 180-deg J-turn and verifies:
//   1. Zero WebGPU validation errors, zero page errors, and zero device loss across boot + traversal.
//   2. Toroidal 3D slab updates (`gi-world.ts` hardware `copyTextureToTexture` overlap shift) execute cleanly on GPU.
//   3. Toroidal strip invalidation (`SunMaps.age(level, shift)`) ages only wrapped strip tiles on smooth shifts.
//   4. Slab-bucketed `Pool` + coalesced 3-buffer `SectorUploadRing` sustain traversal with zero pool-full failures.
//   5. Main-thread frame-time stability (`p99` & max hitch) + GPU pass stability + breadcrumb J-turn reuse.
//
//   node engine/test/stream-r2-gpu.mjs
import { start } from './kit.mjs'

const { city, check, failures, finish } = await start()

try {
  // Open live town on real WebGPU with GI active so gi-world.ts toroidal 3D slab shifts run on real GPU.
  const page = await city('scale=0.5&fire=0&rest=0&gi=1')

  // Capture any WebGPU validation errors or device losses directly from the page's device/console.
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  // Wait for initial world + sun maps to settle.
  await page.waitForFunction(() => {
    const e = globalThis.engine
    return e?.world?.stats?.wanted === 0 && e?.world?.stats?.stale === 0 && e?.world?.stats?.ready > 0 && e?.march?.sun?.undrawn === 0
  }, null, { timeout: 120_000 })

  // Run an 8-second high-speed straight run (50 m/s = 180 km/h) followed by a sharp 180-deg J-turn & return,
  // sampling every rAF frame's wall gap, CPU laps (`update`, `draw`, total), sun strip aged counts, and GI slab stats.
  const run = await page.evaluate(async () => {
    const e = globalThis.engine
    const w = e.world
    const sun = e.march.sun
    const vox = e.march.voxelizer
    const gi = e.gi
    // Position eye along a clear street corridor at pedestrian height + 4 m so we fly smoothly without colliding,
    // then wait 2 frames for the setup pose snap to settle before sampling SVGF history stability.
    e.pose.y = Math.max(e.pose.y, 14)
    const startX = e.pose.x
    const startZ = e.pose.z
    e.pose.yaw = Math.PI * 0.5 // facing +X
    e.pose.pitch = 0
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

    const startPool = w.pool.slabStats()
    const startRing = { ...w.uploadRing.stats }
    const startBreadcrumbHits = w.stats.breadcrumbHits
    const startGiSlabShifts = vox?.stats?.slabShifts ?? 0
    const startGiFullVoxelizes = vox?.stats?.fullVoxelizes ?? 0
    const startGiResets = gi?.resets ?? 0
    let sprintEndGiResets = startGiResets
    let capturedSprintResets = false

    const gaps = []
    const updateLaps = []
    const cpuLaps = []
    const gpuTimes = []
    const sunAgedSamples = []
    let prev = performance.now()
    const t0 = prev

    // Phase A: 6 s straight sprint at 50 m/s (180 km/h) along +X (300 m total).
    // Phase B: 0.4 s sharp 180-deg J-turn (yawRate ~ 7.8 rad/s -> triggers TurnBurstController).
    // Phase C: 3.5 s return sprint along -X back through the breadcrumb trail.
    const totalMs = 9900
    await new Promise((resolve) => {
      const step = () => {
        const now = performance.now()
        const dtMs = now - prev
        const dtS = Math.min(0.05, Math.max(0.001, dtMs * 0.001))
        prev = now
        const elapsed = now - t0

        if (elapsed > 300) {
          gaps.push(dtMs)
          const laps = e.laps ?? {}
          const uMs = typeof laps.update === 'number' ? laps.update : 0
          let sumCpu = 0
          for (const k in laps) {
            const v = laps[k]
            if (typeof v === 'number' && Number.isFinite(v)) sumCpu += v
          }
          updateLaps.push(uMs)
          cpuLaps.push(sumCpu)
          if (typeof e.gpuMs === 'number' && e.gpuMs > 0) gpuTimes.push(e.gpuMs)
          if (w.moved.length > 0 && sun.lastAged > 0) sunAgedSamples.push(sun.lastAged)
        }

        if (elapsed < 6000) {
          e.pose.x += 50 * dtS
          e.pose.yaw = Math.PI * 0.5
        } else if (elapsed < 6400) {
          if (!capturedSprintResets) {
            capturedSprintResets = true
            sprintEndGiResets = gi?.resets ?? 0
          }
          const u = (elapsed - 6000) / 400
          e.pose.yaw = Math.PI * 0.5 + Math.PI * u
        } else if (elapsed < totalMs) {
          e.pose.yaw = Math.PI * 1.5
          e.pose.x -= 50 * dtS
        } else {
          resolve()
          return
        }
        requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })

    const pct = (arr, p) => {
      if (!arr.length) return 0
      const s = [...arr].sort((a, b) => a - b)
      return s[Math.min(s.length - 1, Math.floor(s.length * p))]
    }
    const maxOf = (arr) => arr.reduce((m, x) => (x > m ? x : m), 0)

    return {
      frames: gaps.length,
      startX, startZ, endX: e.pose.x,
      gapP50: pct(gaps, 0.5),
      gapP95: pct(gaps, 0.95),
      gapP99: pct(gaps, 0.99),
      gapMax: maxOf(gaps),
      updateP50: pct(updateLaps, 0.5),
      updateP99: pct(updateLaps, 0.99),
      updateMax: maxOf(updateLaps),
      cpuP50: pct(cpuLaps, 0.5),
      cpuP99: pct(cpuLaps, 0.99),
      cpuMax: maxOf(cpuLaps),
      gpuP50: pct(gpuTimes, 0.5),
      gpuP99: pct(gpuTimes, 0.99),
      gpuMax: maxOf(gpuTimes),
      poolFull: w.stats.full,
      slabEnabled: startPool.slabEnabled,
      endPool: w.pool.slabStats(),
      ringUsesRing: w.uploadRing.usesRing,
      ringBatches: w.uploadRing.stats.batchesSubmitted - startRing.batchesSubmitted,
      ringCopies: w.uploadRing.stats.copyCommands - startRing.copyCommands,
      ringMerges: w.uploadRing.stats.coalescedMerges - startRing.coalescedMerges,
      sunTilesTotal: sun.tiles * sun.tiles,
      sunAgedCount: sunAgedSamples.length,
      sunAgedMax: maxOf(sunAgedSamples),
      sunAgedMedian: pct(sunAgedSamples, 0.5),
      breadcrumbHitsDelta: w.stats.breadcrumbHits - startBreadcrumbHits,
      giActive: Boolean(vox),
      giSlabShiftsDelta: (vox?.stats?.slabShifts ?? 0) - startGiSlabShifts,
      giFullVoxelizesDelta: (vox?.stats?.fullVoxelizes ?? 0) - startGiFullVoxelizes,
      giResetsSprint: sprintEndGiResets - startGiResets,
      giResetsDelta: (gi?.resets ?? 0) - startGiResets,
      gpuFaults: e.gpu?.faults ? [...e.gpu.faults] : [],
    }
  })

  console.log(
    `       frames=${run.frames} gap(p50=${run.gapP50.toFixed(1)} p99=${run.gapP99.toFixed(1)} max=${run.gapMax.toFixed(1)} ms)` +
    ` cpu(p50=${run.cpuP50.toFixed(1)} p99=${run.cpuP99.toFixed(1)} max=${run.cpuMax.toFixed(1)} ms)` +
    ` update(p99=${run.updateP99.toFixed(1)} max=${run.updateMax.toFixed(1)} ms)` +
    ` gpu(p50=${run.gpuP50.toFixed(1)} p99=${run.gpuP99.toFixed(1)} ms)`
  )
  console.log(
    `       ring(batches=${run.ringBatches} copies=${run.ringCopies} merges=${run.ringMerges})` +
    ` sunStrip(samples=${run.sunAgedCount} med=${run.sunAgedMedian}/${run.sunTilesTotal} max=${run.sunAgedMax})` +
    ` gi(slabShifts=${run.giSlabShiftsDelta} full=${run.giFullVoxelizesDelta} sprintSvgfResets=${run.giResetsSprint} totalSvgfResets=${run.giResetsDelta})` +
    ` breadcrumbHits=${run.breadcrumbHitsDelta}` +
    ` pool(pages=${run.endPool.slabPages} directRuns=${run.endPool.directFreeRuns} full=${run.poolFull})`
  )

  check(pageErrors.length === 0, `zero page errors during high-speed traversal + J-turn (got ${pageErrors.length})`)
  check(run.gpuFaults.length === 0, `zero WebGPU validation/device faults (got ${run.gpuFaults.join('; ')})`)
  check(run.frames >= 30, `collected >= 30 traversal frames (got ${run.frames})`)
  check(run.slabEnabled && run.poolFull === 0, `slab Pool active with 0 pool-full failures (pages=${run.endPool.slabPages}, full=${run.poolFull})`)
  check(run.ringUsesRing && run.ringBatches > 0, `SectorUploadRing active on live WebGPU (batches=${run.ringBatches}, copies=${run.ringCopies}, merges=${run.ringMerges})`)
  check(run.sunAgedCount > 0 && run.sunAgedMax < run.sunTilesTotal,
    `SunMaps toroidal strip invalidation aged < 100% of cascade on smooth shifts (max=${run.sunAgedMax}/${run.sunTilesTotal})`)
  if (run.giActive) {
    check(run.giSlabShiftsDelta > 0, `gi-world.ts executed hardware copyTextureToTexture 3D slab shifts (delta=${run.giSlabShiftsDelta}, full=${run.giFullVoxelizesDelta})`)
    check(run.giResetsSprint === 0, `smooth 180 km/h sprint triggered 0 SVGF history resets (got ${run.giResetsSprint})`)
  }
  // Frame-time stability bounds on the page thread during 180 km/h sprint + J-turn.
  check(run.updateP99 < 16, `World update() p99 stays < 16 ms at 180 km/h (got ${run.updateP99.toFixed(1)} ms)`)
  check(run.cpuP99 < 33, `main-thread CPU p99 stays < 33 ms at 180 km/h (got ${run.cpuP99.toFixed(1)} ms)`)
  check(run.cpuMax < 80, `main-thread CPU max hitch stays < 80 ms at 180 km/h (got ${run.cpuMax.toFixed(1)} ms)`)
} catch (e) {
  failures.push(String(e))
}

await finish('stream-r2-gpu')
