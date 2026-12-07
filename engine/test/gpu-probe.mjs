// Real WebGPU test & empirical calibration check for the offscreen GPU micro-probe (engine/page/gpu-probe.ts).
//
// Opens the engine's WebGPU device in Chrome, runs `probeGpuCapacity` (boot budget & manual Auto-detect budget),
// verifies finite positive `marchMpMs`/`bwMpMs`, bounded wall time, zero WebGPU validation faults, and zero net
// GPU buffer/texture leaks in `gpu.ledger`, and prints the classified `QualityTier` across common displays.
//
//   node engine/test/gpu-probe.mjs [--headed]
import { start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()
try {
  const page = await open()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  await page.goto(`${url}/probe?heat=0`)
  await page.waitForFunction(() => document.body.dataset.done, null, { timeout: 90_000 })

  const result = await page.evaluate(async () => {
    const { openGpu } = await import('/probe/gpu.ts')
    const { probeGpuCapacity } = await import('/page/gpu-probe.ts')
    const { selectQualityTier, hardwareFingerprint, memoryTierOf } = await import('/page/auto-detect.ts')
    const gpu = await openGpu()
    let lost = false
    gpu.onLost(() => { lost = true })
    const before = gpu.ledger.snapshot()
    const bootProbe = await probeGpuCapacity(gpu, { budgetMs: 90, batches: 3, isLost: () => lost })
    const afterBoot = gpu.ledger.snapshot()
    const manualProbe = await probeGpuCapacity(gpu, { budgetMs: 200, batches: 5, isLost: () => lost })
    const afterManual = gpu.ledger.snapshot()
    const info = gpu.adapter.info ?? {}
    const fp = hardwareFingerprint({
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
      isFallbackAdapter: gpu.adapter.isFallbackAdapter,
      canF16: gpu.canF16,
      maxStorageBufferBindingSize: gpu.adapter.limits.maxStorageBufferBindingSize,
    })
    const memTier = memoryTierOf({
      touch: navigator.maxTouchPoints ?? 0,
      shortSide: Math.min(screen.width, screen.height),
      ua: navigator.userAgent,
      hasUaData: 'userAgentData' in navigator,
      deviceMemory: navigator.deviceMemory,
      hardwareConcurrency: navigator.hardwareConcurrency,
      maxBufferSize: gpu.adapter.limits.maxBufferSize,
    })
    const displays = {
      hd: { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 60 },
      qhd: { cssWidth: 2560, cssHeight: 1440, dpr: 1, refreshHz: 60 },
      uw: { cssWidth: 3440, cssHeight: 1440, dpr: 1, refreshHz: 60 },
      uhd4k: { cssWidth: 3840, cssHeight: 2160, dpr: 1, refreshHz: 60 },
    }
    const tiers = manualProbe
      ? Object.fromEntries(Object.entries(displays).map(([k, d]) => [k, selectQualityTier(manualProbe.rates, d, memTier, { isFallbackAdapter: gpu.adapter.isFallbackAdapter, hasCompute: true })]))
      : null
    const faults = [...gpu.faults]
    try { gpu.device.destroy() } catch { /* ignore */ }
    return {
      lost,
      faults,
      canF16: gpu.canF16,
      sceneFormat: gpu.sceneFormat,
      info: { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description },
      fp,
      memTier,
      before,
      afterBoot,
      afterManual,
      bootProbe,
      manualProbe,
      tiers,
    }
  })

  check(!pageErrors.length, `page errors: ${pageErrors.join(' | ')}`)
  check(!result.lost, 'GPU device was lost during micro-probe')
  check(!result.faults.length, `WebGPU validation faults: ${result.faults.join(' | ')}`)
  check(!!result.bootProbe, 'boot micro-probe returned null')
  check(!!result.manualProbe, 'manual micro-probe returned null')
  if (result.bootProbe) {
    check(result.bootProbe.rates.marchMpMs > 0 && Number.isFinite(result.bootProbe.rates.marchMpMs), `invalid boot marchMpMs: ${result.bootProbe.rates.marchMpMs}`)
    check(result.bootProbe.rates.bwMpMs > 0 && Number.isFinite(result.bootProbe.rates.bwMpMs), `invalid boot bwMpMs: ${result.bootProbe.rates.bwMpMs}`)
    check(result.bootProbe.wallMs < 1500, `boot probe wall time excessive: ${result.bootProbe.wallMs} ms`)
  }
  if (result.manualProbe) {
    check(result.manualProbe.rates.marchMpMs > 0 && Number.isFinite(result.manualProbe.rates.marchMpMs), `invalid manual marchMpMs: ${result.manualProbe.rates.marchMpMs}`)
    check(result.manualProbe.rates.bwMpMs > 0 && Number.isFinite(result.manualProbe.rates.bwMpMs), `invalid manual bwMpMs: ${result.manualProbe.rates.bwMpMs}`)
    check(result.manualProbe.wallMs < 2000, `manual probe wall time excessive: ${result.manualProbe.wallMs} ms`)
  }
  // Exact zero net leak in GPU ledger across both probe runs
  check(result.afterBoot.totalBytes === result.before.totalBytes, `boot probe leaked GPU bytes: ${result.before.totalBytes} -> ${result.afterBoot.totalBytes}`)
  check(result.afterBoot.buffers === result.before.buffers && result.afterBoot.textures === result.before.textures, `boot probe leaked GPU handles: bufs ${result.before.buffers}->${result.afterBoot.buffers}, texs ${result.before.textures}->${result.afterBoot.textures}`)
  check(result.afterManual.totalBytes === result.before.totalBytes, `manual probe leaked GPU bytes: ${result.before.totalBytes} -> ${result.afterManual.totalBytes}`)

  console.log(`gpu-probe: ${result.info.vendor ?? ''} ${result.info.architecture ?? ''} ${result.info.description ?? ''} (sceneFormat=${result.sceneFormat}, f16=${result.canF16}, memTier=${result.memTier})`)
  if (result.bootProbe) {
    console.log(`  boot   (${result.bootProbe.wallMs} ms): raw march=${result.bootProbe.rawMarchMpMs.toFixed(2)} bw=${result.bootProbe.rawBwMpMs.toFixed(2)} ms/MP -> norm march=${result.bootProbe.rates.marchMpMs.toFixed(2)} bw=${result.bootProbe.rates.bwMpMs.toFixed(2)}`)
  }
  if (result.manualProbe) {
    console.log(`  manual (${result.manualProbe.wallMs} ms): raw march=${result.manualProbe.rawMarchMpMs.toFixed(2)} bw=${result.manualProbe.rawBwMpMs.toFixed(2)} ms/MP -> norm march=${result.manualProbe.rates.marchMpMs.toFixed(2)} bw=${result.manualProbe.rates.bwMpMs.toFixed(2)}`)
  }
  if (result.tiers) {
    for (const [label, dec] of Object.entries(result.tiers)) {
      const est = dec.breakdown.map((b) => `${b.tier}=${b.predictedMs}ms`).join(' ')
      console.log(`  ${label.padEnd(5)} -> ${dec.tier.padEnd(5)} (${est})`)
    }
  }
} catch (e) {
  failures.push(String(e))
}
await finish('gpu-probe')
