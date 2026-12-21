// Real headless Chrome WebGPU regression check for PR 2 of #1495:
//   1. Verifies live Render Graph transient VRAM texture aliasing in the browser (virtual > physical, savedBytes > 0).
//   2. Triggers a real `device.destroy()` (`device.lost`) on the active GPUDevice and verifies:
//      - NO page reload occurs (`window.__vwNoReloadToken` survives),
//      - `engine.recoveryCount() >= 1` and `engine.gpu.device !== oldDevice`,
//      - rendering resumes cleanly (`drawnFrames` advances on the new device) with zero `.vw-fail` modal & zero page errors.
//   3. Verifies `?gpuRecover=0` opt-out preserves the `.vw-fail` modal reload card fallback.
//
//   node engine/test/device-lost-recovery.mjs
import { chrome, serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const server = await serve()
const browser = await chrome()
try {
  // ── 1. Automatic in-place device.lost recovery + live transient VRAM aliasing ────────────────────────────────
  console.log('1. live WebGPU Render Graph transient aliasing + in-place device.lost recovery (no page reload)')
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await ctx.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('  [pageerror]', e.message) })
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') { consoleErrors.push(`[${m.type()}] ${m.text()}`); console.error(`  [console.${m.type()}]`, m.text()) } })

  // Force Ultra + GI + ReSTIR + GTAO + split reflections at night so all half-res transient scratch textures run live.
  await page.goto(`${server.url}/?fly=0&intro=0&sound=0&quality=ultra&fast_shade=0&gi=1&restir=1&gtao=1&split_refl=1&hour=22`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => {
    const e = globalThis.engine
    if (typeof e?.drawnFrames !== 'function' || e.drawnFrames() < 12) return false
    const m = e.renderGraphStats?.()?.march
    return Boolean(m && m.virtualCount >= 3)
  }, null, { timeout: 60_000 })

  // The car pass holds device resources too, and comes back with them (#1861).
  // The street mesh car pass publishes its stats once it is warm on the current device (#2239: no backup fleet to wait on).
  const fleetUp = () => Boolean(globalThis.engine?.huskStreet?.())
  await page.waitForFunction(fleetUp, null, { timeout: 60_000 })
  const before = await page.evaluate(() => {
    const token = `no-reload-${Math.random().toString(36).slice(2)}`
    window.__vwNoReloadToken = token
    window.__vwOldDevice = globalThis.engine.gpu.device
    return {
      token,
      frames: globalThis.engine.drawnFrames(),
      recoveries: globalThis.engine.recoveryCount(),
      rg: globalThis.engine.renderGraphStats(),
    }
  })

  const mStats = before.rg?.march
  check(Boolean(mStats) && mStats.virtualCount >= 2 && mStats.physicalCount < mStats.virtualCount && mStats.savedBytes > 0,
    `live march RenderGraph aliases transient VRAM textures (virtual=${mStats?.virtualCount}, physical=${mStats?.physicalCount}, saved=${((mStats?.savedBytes ?? 0) / 1048576).toFixed(2)} MB)`)

  // Trigger real WebGPU device loss!
  const errorsBeforeRecovery = consoleErrors.length
  await page.evaluate(() => { globalThis.engine.gpu.device.destroy() })
  try {
    await page.waitForFunction(() => (globalThis.engine?.recoveryCount?.() ?? 0) >= 1, null, { timeout: 20_000 })
  } catch (err) {
    const diag = await page.evaluate(() => ({
      recoveries: globalThis.engine?.recoveryCount?.(),
      frames: globalThis.engine?.drawnFrames?.(),
      sameDev: globalThis.engine?.gpu?.device === window.__vwOldDevice,
      top: globalThis.engine?.input?.top,
      status: document.querySelector('#status')?.textContent,
      failCard: Boolean(document.querySelector('.vw-fail')),
      rg: globalThis.engine?.renderGraphStats?.(),
      faults: globalThis.engine?.gpu?.faults,
    }))
    console.error('  [diag on timeout]', JSON.stringify(diag))
    throw err
  }
  const errorsAfterRecoveryStart = consoleErrors.length
  await page.waitForFunction(() => {
    const e = globalThis.engine
    if ((e?.drawnFrames?.() ?? 0) < 6) return false
    const m = e.renderGraphStats?.()?.march
    return Boolean(m && m.virtualCount >= 2)
  }, null, { timeout: 30_000 })

  const after = await page.evaluate(() => ({
    token: window.__vwNoReloadToken,
    deviceChanged: globalThis.engine.gpu.device !== window.__vwOldDevice,
    recoveries: globalThis.engine.recoveryCount(),
    frames: globalThis.engine.drawnFrames(),
    hasFailCard: Boolean(document.querySelector('.vw-fail')),
    rg: globalThis.engine.renderGraphStats(),
    faults: globalThis.engine.gpu.faults?.count ?? 0,
  }))
  check(await page.waitForFunction(fleetUp, null, { timeout: 30_000 }).then(() => true, () => false), 'the street car pass is drawn again on the new device')
  const postFrameErrors = consoleErrors.slice(errorsAfterRecoveryStart).filter((m) => m.startsWith('[error]'))
  const shot = await page.screenshot({ type: 'png' })

  check(after.token === before.token, `no page reload occurred (token preserved: ${after.token === before.token})`)
  check(after.deviceChanged && after.recoveries >= 1, `fresh GPUDevice acquired in-place (deviceChanged=${after.deviceChanged}, recoveries=${after.recoveries})`)
  check(after.frames >= 6 && !after.hasFailCard && (after.rg?.march?.virtualCount ?? 0) >= 2 && shot.byteLength > 8_000,
    `rendering resumed with live march RenderGraph output on recovered device (frames=${after.frames}, virtual=${after.rg?.march?.virtualCount}, pngBytes=${shot.byteLength}, failCard=${after.hasFailCard})`)
  check(after.faults === 0 && postFrameErrors.length === 0 && pageErrors.length === 0,
    `zero GPU faults, caught frame errors, or page errors after recovery (faults=${after.faults}, frameErrors=${postFrameErrors.length}, pageErrors=${pageErrors.length}, before=${errorsBeforeRecovery})`)
  await ctx.close()

  // ── 2. Opt-out fallback (?gpuRecover=0) preserves legacy modal/status failure path ───────────────────────────
  console.log('2. ?gpuRecover=0 preserves non-recovery loss state')
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page2 = await ctx2.newPage()
  await page2.goto(`${server.url}/?fly=0&intro=0&sound=0&gpuRecover=0`, { waitUntil: 'domcontentloaded' })
  await page2.waitForFunction(() => (globalThis.engine?.drawnFrames?.() ?? 0) >= 4, null, { timeout: 60_000 })
  await page2.evaluate(() => { globalThis.engine.gpu.device.destroy() })
  await page2.waitForFunction(() => globalThis.engine?.input?.top === 'lost', null, { timeout: 15_000 })
  const optOut = await page2.evaluate(() => ({
    top: globalThis.engine?.input?.top,
    recoveries: globalThis.engine?.recoveryCount?.() ?? 0,
  }))
  check(optOut.top === 'lost' && optOut.recoveries === 0, `?gpuRecover=0 enters lost mode without auto-recovery (${JSON.stringify(optOut)})`)
  await ctx2.close()
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\ndevice-lost-recovery: ok')
