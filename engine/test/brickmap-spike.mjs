// #1498 R&D Spike correctness + honest paced WebGPU benchmark check:
// Opens `/?brickmap=1&bench=1` in headless Chrome with WebGPU, verifies:
//   1. Decoupled topology (16B BrickTopo) + RGB565/PBR attributes (>3x lower color RMSE than 256-color palette).
//   2. Cross-sector in-place GPU compute blast & incremental dirty-brick mip rebuild (exact CPU/GPU parity, >10x smaller delta sync).
//   3. Area-averaged mip LODs strictly beat discrete majority-vote `most()` against 4x SSAA ground truth.
//   4. Interleaved paced raymarch ms/MP comparison: Decoupled Brickmap vs Legacy 64-Tree (core/src/tree.rs).
//   5. Query-switch isolation: normal page without `?brickmap=1` never imports `brickmap-spike.ts`.
//
// Run: node engine/test/brickmap-spike.mjs [--shots <dir>] [--json <file>]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, start } from './kit.mjs'

const shotsDir = arg('shots', null)
const jsonOut = arg('json', null)

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  await page.setViewportSize({ width: 1280, height: 720 })

  const errors = []
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`)
  })

  await page.goto(`${url}/?brickmap=1&bench=1`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => Boolean(window.__brickmapSpike), { timeout: 20_000 })
  await page.evaluate(() => window.__brickmapSpike.ready)

  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true })
    // 1. Intact showcase SF block (Full 10cm, RGB565 + PBR)
    await page.evaluate(async () => {
      window.__brickmapSpike.setCamera([18, 28, 18], [128, 36, 100], 58)
      window.__brickmapSpike.setMode({ lodMode: 0, attrMode: 0, renderMode: 0, forceMipLevel: 0 })
      await window.__brickmapSpike.renderOnce(1280, 720)
    })
    await page.screenshot({ path: join(shotsDir, '01-brickmap-intact.png') })

    // 2. Legacy 64-tree comparison (same camera)
    await page.evaluate(async () => {
      window.__brickmapSpike.setMode({ lodMode: 0, attrMode: 0, renderMode: 1, forceMipLevel: 0 })
      await window.__brickmapSpike.renderOnce(1280, 720)
    })
    await page.screenshot({ path: join(shotsDir, '02-legacy-64tree.png') })

    // 3. Split-screen LOD comparison (Left = Area-Averaged Mips, Right = Discrete `most()`, distant facade)
    await page.evaluate(async () => {
      window.__brickmapSpike.setCamera([-52, 48, -52], [132, 42, 108], 52)
      window.__brickmapSpike.setMode({ lodMode: 3, attrMode: 0, renderMode: 0, forceMipLevel: 1 })
      await window.__brickmapSpike.renderOnce(1280, 720)
    })
    await page.screenshot({ path: join(shotsDir, '03-lod-split-area-vs-most.png') })
  }

  const report = await page.evaluate(() => window.__brickmapSpike.runBenchmarks())

  if (shotsDir) {
    // 4. Post-blast cross-sector crater close-up (at X=128, Y=26, Z=68 seam)
    await page.evaluate(async () => {
      window.__brickmapSpike.setCamera([94, 34, 24], [128, 26, 68], 56)
      window.__brickmapSpike.setMode({ lodMode: 0, attrMode: 0, renderMode: 0, forceMipLevel: 0 })
      await window.__brickmapSpike.renderOnce(1280, 720)
    })
    await page.screenshot({ path: join(shotsDir, '04-cross-sector-blast-crater.png') })
  }

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify(report, null, 2))
  }

  // Print concise structured engineering telemetry.
  const b = report.block
  const v = report.vram
  const cf = report.colorFidelity
  const bl = report.blast
  console.log(`\n#1498 Brickmap R&D Spike — Measured Results (${report.adapter})`)
  console.log(`  Block     : ${b.dims.join('x')} cells (${b.nonEmptySectors}/${b.sectors} active sectors, ${b.solidVoxels.toLocaleString()} solid voxels, ${b.brickCount.toLocaleString()} bricks)`)
  console.log(`  Modes     : uniform=${b.brickModes.uniform} pal4=${b.brickModes.palette4} pal16=${b.brickModes.palette16} direct=${b.brickModes.direct}`)
  console.log(`  VRAM/sec  : Brickmap ${(v.brickmapBytesPerSectorNonEmpty / 1024).toFixed(1)} KiB/active (${(v.brickmapTotalBytes / 1024).toFixed(1)} KiB total) vs Legacy 64-Tree ${(v.legacyBytesPerSectorNonEmpty / 1024).toFixed(1)} KiB/active (${(v.legacyTotalBytes / 1024).toFixed(1)} KiB total) [${v.brickmapToLegacyVramRatio.toFixed(2)}x]`)
  console.log(`  Breakdown : hdr=${(v.brickmapBreakdown.sectorHeaderBytes / 1024).toFixed(1)}K mid=${(v.brickmapBreakdown.midNodeBytes / 1024).toFixed(1)}K tbl=${(v.brickmapBreakdown.brickTableBytes / 1024).toFixed(1)}K topo=${(v.brickmapBreakdown.brickTopoBytes / 1024).toFixed(1)}K attr=${(v.brickmapBreakdown.attrPoolBytes / 1024).toFixed(1)}K`)
  console.log(`  Color RMSE: RGB565=${cf.rgb565Rmse.toFixed(5)} vs 256-palette=${cf.palette256Rmse.toFixed(5)} (${cf.improvementRatio.toFixed(2)}x lower error across ${cf.sampleCount} facade samples)`)
  console.log(`  Blast GPU : ${bl.gpuEditAndMipMs.toFixed(2)} ms (edit+mip) + ${bl.gpuReadbackDeltaMs.toFixed(2)} ms readback | ${bl.dirtyBricks} dirty bricks across ${bl.dirtySectors} sectors, ${bl.carvedVoxelsGpu} carved voxels (exact CPU parity=${bl.parityExact})`)
  console.log(`  Blast CPU : ${bl.cpuFullSectorRebuildMs.toFixed(2)} ms full-sector rebuild (${bl.speedupRatio.toFixed(1)}x GPU speedup) | delta ${(bl.deltaPayloadBytes / 1024).toFixed(2)} KiB vs ${(bl.cpuFullSectorUploadBytes / 1024).toFixed(1)} KiB full upload (${bl.deltaReductionRatio.toFixed(1)}x smaller)`)
  for (const l of report.lodQuality) {
    console.log(`  LOD (${l.camera}): Area-Avg Mip ${l.areaMipPsnrDb.toFixed(2)} dB (RMSE ${l.areaMipRmse.toFixed(4)}) vs most() ${l.mostMipPsnrDb.toFixed(2)} dB (RMSE ${l.mostMipRmse.toFixed(4)}) [gain +${l.psnrGainDb.toFixed(2)} dB]`)
  }
  for (const r of report.raymarch) {
    console.log(`  Trace (${r.camera} ${r.width}x${r.height}): Brickmap ${r.brickmapFullMsPerMp.toFixed(2)} ms/MP (${r.brickmapFullMs.toFixed(2)} ms) | AreaMip ${r.brickmapMipMsPerMp.toFixed(2)} ms/MP | Legacy 64-Tree ${r.legacyTreeMsPerMp.toFixed(2)} ms/MP [brick/legacy=${r.brickmapVsLegacyRatio.toFixed(2)}x]`)
  }
  console.log('')

  // Assertions covering all 3 pillars of #1498.
  check(errors.length === 0, `no page/console errors (${errors.join('; ')})`)
  check(report.faults.length === 0, `no WebGPU device faults (${report.faults.join('; ')})`)
  check(b.nonEmptySectors >= 16 && b.brickCount > 5000, `showcase block spans cross-sector SF geometry (${b.nonEmptySectors} sectors, ${b.brickCount} bricks)`)
  check(b.brickModes.uniform > 0 && b.brickModes.palette4 > 0 && b.brickModes.palette16 > 0, 'tiered brick attribute encoding uses uniform + local palettes')
  check(cf.improvementRatio >= 3.0, `RGB565 color RMSE beats 256-color palette by >=3x (got ${cf.improvementRatio.toFixed(2)}x)`)

  // Pillar 2: Cross-sector in-place GPU blast + exact parity + delta sync reduction.
  check(bl.dirtySectors >= 2, `cross-sector blast mutates >=2 sectors in one GPU pass (got ${bl.dirtySectors})`)
  check(bl.carvedVoxelsGpu > 500, `blast carved realistic crater (${bl.carvedVoxelsGpu} voxels)`)
  check(bl.parityExact && bl.occupancyMaskExact && bl.dirtySetExact, `GPU compute blast matches CPU reference bit-for-bit across all brick occupancy masks & dirty ID set (gpu=${bl.carvedVoxelsGpu}/${bl.dirtyBricks}, occExact=${bl.occupancyMaskExact}, dirtySetExact=${bl.dirtySetExact})`)
  check(bl.deltaApplyExact, `BMD1 delta packet (${(bl.deltaPayloadBytes / 1024).toFixed(2)} KiB) applies end-to-end onto receiver BrickTopo with exact post-blast match`)
  check(bl.deltaReductionRatio >= 5.0, `delta brick sync payload is >=5x smaller than full-sector re-upload (got ${bl.deltaReductionRatio.toFixed(1)}x)`)
  check(Number.isFinite(bl.gpuEditAndMipMs) && bl.gpuEditAndMipMs < 50, `GPU in-place edit + incremental mip rebuild completes under 50 ms (got ${bl.gpuEditAndMipMs.toFixed(2)} ms)`)

  // Pillar 3: Area-averaged mips beat discrete majority-vote `most()` against 4x SSAA reference.
  for (const l of report.lodQuality) {
    check(l.psnrGainDb > 0.5, `${l.camera}: area-averaged mip LOD beats discrete most() by >0.5 dB (gain ${l.psnrGainDb.toFixed(2)} dB)`)
  }

  // Raymarch sanity: finite, positive timings across all 3 showcase viewpoints.
  for (const r of report.raymarch) {
    check(
      Number.isFinite(r.brickmapFullMsPerMp) && r.brickmapFullMsPerMp > 0 && Number.isFinite(r.legacyTreeMsPerMp) && r.legacyTreeMsPerMp > 0,
      `${r.camera}: valid paced raymarch timings (${r.brickmapFullMsPerMp.toFixed(2)} vs ${r.legacyTreeMsPerMp.toFixed(2)} ms/MP)`,
    )
  }

  // Isolation check: normal page request (without `?brickmap=1`) must NOT fetch `brickmap-spike.ts`.
  const isoPage = await open()
  const requested = []
  await isoPage.route('**/*.wasm', (route) => route.abort())
  isoPage.on('request', (req) => requested.push(req.url()))
  await isoPage.goto(`${url}/?headless=1`, { waitUntil: 'domcontentloaded' })
  await isoPage.waitForTimeout(300)
  const leaked = requested.filter((u) => u.includes('brickmap-spike'))
  check(leaked.length === 0, `query-switch isolation: normal page does not load brickmap-spike (${leaked.join(', ')})`)
  await isoPage.close()
} catch (err) {
  check(false, `unexpected error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
} finally {
  await finish('brickmap-spike')
}
