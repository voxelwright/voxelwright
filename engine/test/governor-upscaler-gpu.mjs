// Real headless Chrome WebGPU regression test for #1598:
//   1. Strictly honors player Dynamic Resolution OFF even when changing upscaler presets / modes under heavy GPU load.
//   2. Keeps the dynamic resolution governor active when Dynamic Resolution is ON alongside an upscaler preset.
//   3. Sheds optional render passes FIRST before scaling down and clamps resolution at the high crisp floor
//      (>= 0.80x desktop; ~1.3-1.6M px sharp ~2x Retina + RCAS on 3x DPR phones — never 0.5x blurry mush).
//
//   node engine/test/governor-upscaler-gpu.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pilotDirectory } from '../serve/studio.mjs'
import { chrome, here, serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const server = await serve()
const browser = await chrome()
try {
  // ── 1. Desktop heavy night Ultra scene (1920x1080) ──────────────────────────────────────────────────────────
  console.log('1. Desktop heavy Ultra night scene: Dynamic Resolution OFF honored & ON+preset crisp-first shedding')
  {
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('  [pageerror]', e.message) })

    await page.goto(`${server.url}/?fly=0&intro=0&sound=0&quality=ultra&fast_shade=0&gi=1&restir=1&gtao=1&vol_clouds=1&froxel_fog=1&hour=22`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => {
      const e = globalThis.engine
      return Boolean(e && typeof e.frames === 'number' && e.frames >= 16 && e.governor && e.upscaler && e.graphics)
    }, null, { timeout: 90_000 })

    // 1a. Explicitly turn Dynamic Resolution OFF and cycle upscaler presets — governor must stay OFF (pinned, shed=0).
    const offCheck = await page.evaluate(async () => {
      const e = globalThis.engine
      e.graphics.resolution = { auto: false }
      const states = []
      for (const preset of ['quality', 'balanced', 'native']) {
        e.upscaler.preset = preset
        states.push({
          asked: preset,
          preset: e.upscaler.preset,
          auto: e.graphics.resolution.auto,
          pinned: e.graphics.pinned,
          role: e.governor.role,
          scale: e.scale,
          shed: e.governor.shed,
        })
      }
      // Run ~45 live frames with Dynamic Resolution OFF under heavy Ultra night load: governor must stay off.
      const startFrames = e.frames
      await new Promise((resolve) => {
        const tick = () => {
          if (e.frames - startFrames >= 45) resolve()
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      return {
        states,
        afterLoad: {
          auto: e.graphics.resolution.auto,
          pinned: e.graphics.pinned,
          role: e.governor.role,
          scale: e.scale,
          shed: e.governor.shed,
        },
      }
    })
    for (const s of offCheck.states) {
      check(!s.auto && s.pinned && s.role === 'off' && s.shed === 0 && s.preset === s.asked,
        `Dynamic Resolution OFF stays off after upscaler.preset=${s.asked} (auto=${s.auto}, role=${s.role}, scale=${s.scale}, shed=${s.shed})`)
    }
    check(!offCheck.afterLoad.auto && offCheck.afterLoad.pinned && offCheck.afterLoad.role === 'off' && offCheck.afterLoad.shed === 0 && offCheck.afterLoad.scale === 1,
      `Dynamic Resolution OFF stays pinned under live heavy Ultra load (role=${offCheck.afterLoad.role}, scale=${offCheck.afterLoad.scale}, shed=${offCheck.afterLoad.shed})`)

    // 1b. Turn Dynamic Resolution ON and select 'native' preset: governor stays active, clamps floor >= 0.80x, sheds passes FIRST.
    const onCheck = await page.evaluate(async () => {
      const e = globalThis.engine
      e.graphics.resolution = { auto: true }
      e.upscaler.preset = 'native'
      const initial = {
        auto: e.graphics.resolution.auto,
        pinned: e.graphics.pinned,
        role: e.governor.role,
        preset: e.upscaler.preset,
        floor: e.governor.floor,
        range: e.governor.range,
        scale: e.scale,
      }
      const trace = []
      const deadline = performance.now() + 6000
      const startFrames = e.frames
      await new Promise((resolve) => {
        const tick = () => {
          trace.push({ scale: e.governor.scale, shed: e.governor.shed, role: e.governor.role, paceMs: e.governor.paceMs })
          if ((e.frames - startFrames >= 120 && e.governor.shed > 0) || performance.now() >= deadline) resolve()
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      // Also test selecting 'quality' preset while Dynamic Resolution is ON: must NOT disable governor!
      e.upscaler.preset = 'quality'
      const qualityWhileOn = {
        auto: e.graphics.resolution.auto,
        pinned: e.graphics.pinned,
        role: e.governor.role,
        preset: e.upscaler.preset,
        scale: e.scale,
        floor: e.governor.floor,
      }
      const faults = Array.isArray(e.gpu?.faults) ? e.gpu.faults.length : (e.gpu?.faults?.count ?? 0)
      return { initial, trace, qualityWhileOn, faults }
    })

    check(onCheck.initial.auto && !onCheck.initial.pinned && onCheck.initial.role === 'drive' && onCheck.initial.preset === 'native',
      `Dynamic Resolution ON + preset='native' keeps governor active (role=${onCheck.initial.role}, preset=${onCheck.initial.preset})`)
    check(onCheck.initial.floor >= 0.8 - 1e-6,
      `Desktop crisp floor >= 0.80x (got floor=${onCheck.initial.floor})`)

    const minScale = Math.min(...onCheck.trace.map((t) => t.scale))
    const maxShed = Math.max(...onCheck.trace.map((t) => t.shed))
    const firstScaleDrop = onCheck.trace.findIndex((t, i) => i > 0 && t.scale < onCheck.trace[0].scale - 1e-6)
    const firstShed = onCheck.trace.findIndex((t) => t.shed > 0)
    check(minScale >= 0.8 - 1e-6,
      `Live heavy Ultra desktop scene clamps scale >= 0.80x, never 0.5x mush (minScale=${minScale.toFixed(3)}, frames=${onCheck.trace.length})`)
    if (firstScaleDrop >= 0 && firstShed >= 0) {
      check(firstShed <= firstScaleDrop,
        `Optional passes shed BEFORE scaling resolution down (firstShed@${firstShed}, firstScaleDrop@${firstScaleDrop}, maxShed=${maxShed})`)
    } else if (maxShed > 0) {
      check(true, `Optional passes shed (maxShed=${maxShed}) without needing to drop below initial scale (${onCheck.trace[0]?.scale?.toFixed(3)})`)
    } else {
      check(minScale >= 0.8 - 1e-6, `GPU held target cleanly at crisp scale (minScale=${minScale.toFixed(3)}, maxShed=${maxShed})`)
    }

    check(onCheck.qualityWhileOn.auto && !onCheck.qualityWhileOn.pinned && onCheck.qualityWhileOn.role === 'drive' && onCheck.qualityWhileOn.preset === 'quality' && Math.abs(onCheck.qualityWhileOn.scale - 0.67) < 0.015,
      `Selecting 'quality' preset with Dynamic Resolution ON keeps governor active (role=${onCheck.qualityWhileOn.role}, auto=${onCheck.qualityWhileOn.auto}, scale=${onCheck.qualityWhileOn.scale})`)
    check(onCheck.faults === 0 && pageErrors.length === 0,
      `Zero WebGPU faults (${onCheck.faults}) and zero page errors (${pageErrors.length}) on desktop`)
    await ctx.close()
  }

  // ── 2. 3x DPR Phone profile (iPhone 17 Pro Max 440x956 @ 3x DPR, med tier) ──────────────────────────────────
  console.log('2. 3x DPR Phone med scene: sharp ~1.3-1.6M px + RCAS, active governor with preset, OFF honored')
  {
    const ctx = await browser.newContext({
      viewport: { width: 440, height: 956 },
      screen: { width: 440, height: 956 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    })
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('  [pageerror]', e.message) })

    await page.goto(`${server.url}/?fly=0&intro=0&sound=0&tier=phone&quality=med&hour=22`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => {
      const e = globalThis.engine
      return Boolean(e && typeof e.frames === 'number' && e.frames >= 16 && e.governor && e.upscaler && e.graphics)
    }, null, { timeout: 90_000 })

    const phone = await page.evaluate(() => {
      const e = globalThis.engine
      const c = document.querySelector('canvas')
      const canvasPx = c ? c.width * c.height : 0
      const floor = e.governor.floor
      const minRenderedPx = Math.round(canvasPx * floor * floor)
      const initial = {
        canvasW: c?.width ?? 0,
        canvasH: c?.height ?? 0,
        canvasPx,
        scale: e.scale,
        floor,
        minRenderedPx,
        sharpness: e.upscaler.sharpness,
        auto: e.graphics.resolution.auto,
        role: e.governor.role,
      }
      // Dynamic Resolution ON + upscaler preset 'quality' keeps governor active (never 'off').
      e.upscaler.preset = 'quality'
      const withQualityPreset = {
        auto: e.graphics.resolution.auto,
        pinned: e.graphics.pinned,
        role: e.governor.role,
        preset: e.upscaler.preset,
        scale: e.scale,
      }
      // Explicitly turn Dynamic Resolution OFF + pick 'balanced' -> strictly honored.
      e.graphics.resolution = { auto: false }
      e.upscaler.preset = 'balanced'
      const withManualOff = {
        auto: e.graphics.resolution.auto,
        pinned: e.graphics.pinned,
        role: e.governor.role,
        preset: e.upscaler.preset,
        scale: e.scale,
        shed: e.governor.shed,
      }
      return { initial, withQualityPreset, withManualOff, faults: Array.isArray(e.gpu?.faults) ? e.gpu.faults.length : (e.gpu?.faults?.count ?? 0) }
    })

    check(phone.initial.canvasPx >= 1_300_000 && phone.initial.canvasPx <= 1_600_000,
      `3x DPR phone med backing canvas in sharp ~1.3-1.6M px band (${phone.initial.canvasW}x${phone.initial.canvasH} = ${phone.initial.canvasPx} px)`)
    check(phone.initial.floor >= 0.95 - 1e-6 && phone.initial.minRenderedPx >= 1_290_000,
      `3x DPR phone med crisp floor >= 0.95x (${phone.initial.minRenderedPx} px rendered, never 0.5x mush)`)
    check(phone.initial.sharpness > 0,
      `3x DPR phone med keeps RCAS sharpening enabled (sharpness=${phone.initial.sharpness})`)
    check(phone.withQualityPreset.auto && !phone.withQualityPreset.pinned && phone.withQualityPreset.role === 'drive' && phone.withQualityPreset.preset === 'quality',
      `Phone Dynamic Resolution ON + quality preset keeps governor active (role=${phone.withQualityPreset.role}, auto=${phone.withQualityPreset.auto})`)
    check(!phone.withManualOff.auto && phone.withManualOff.pinned && phone.withManualOff.role === 'off' && phone.withManualOff.preset === 'balanced' && phone.withManualOff.shed === 0,
      `Phone Dynamic Resolution OFF + balanced preset stays strictly off (role=${phone.withManualOff.role}, scale=${phone.withManualOff.scale})`)
    check(phone.faults === 0 && pageErrors.length === 0,
      `Zero WebGPU faults (${phone.faults}) and zero page errors (${pageErrors.length}) on phone`)
    await ctx.close()
  }

  // ── 3. #1797 Phone landscape (real SF paged tiles): min crisp floor >= 0.90, 0 cascadeMips on min, high LOCAL_OCCLUDE=0 & mips reactivate ──
  console.log('3. #1797 Phone landscape (826x378 @ 3x DPR, SF paged) min crisp floor >= 0.90, cascadeMips gating & high LOCAL_OCCLUDE=0')
  {
    const tileDir = pilotDirectory(here, 'tiles')
    const manifest = JSON.parse(readFileSync(join(tileDir, 'manifest.json'), 'utf8'))
    const tileIndex = {
      levels: manifest.levels.map(({ size, gstep }) => ({ size, gstep })),
      tiles: manifest.levels.map((l) => Object.keys(l.tiles).map((k) => k.split('_').map(Number))),
      squares: [],
    }
    const ctx = await browser.newContext({
      viewport: { width: 826, height: 378 },
      screen: { width: 826, height: 378 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    })
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('  [pageerror]', e.message) })
    await page.route('**/bay/tiles/**', (route) => {
      const p = new URL(route.request().url()).pathname.slice(5)
      if (p === 'tiles/index.json') return route.fulfill({ json: tileIndex })
      return route.fulfill({ path: join(tileDir, p) })
    })
    await page.route('**/bay/earth/**', (route) => route.fulfill({ status: 204 }))

    await page.goto(`${server.url}/?bay=1&at=52008,75,67056&look=170,-20&fly=0&intro=0&sound=0&tier=phone&quality=min&hour=21.5`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => {
      const e = globalThis.engine
      return Boolean(e && typeof e.frames === 'number' && e.frames >= 20 && e.governor && e.upscaler && e.graphics && e.world?.paged && e.world.stats.ready > 0)
    }, null, { timeout: 90_000 })

    const minRes = await page.evaluate(async () => {
      const e = globalThis.engine
      // Selecting 'performance' (0.50) preset while Dynamic Resolution is ON on phone min MUST keep scale >= 0.90.
      e.upscaler.preset = 'performance'
      const startFrames = e.frames
      await new Promise((resolve) => {
        const tick = () => (e.frames - startFrames >= 12 ? resolve() : requestAnimationFrame(tick))
        requestAnimationFrame(tick)
      })
      const minScale = e.scale
      const minFloor = e.governor.floor
      const minMip = e.world?.paged?.stats?.cascadeMips ?? null
      const minMipDispatches = minMip ? minMip.dispatches : -1
      const minMipBuilt = minMip ? minMip.sectorsBuilt : -1
      const minMipSlots = minMip ? minMip.slotCount : 0
      // Switch to high on phone and verify LOCAL_OCCLUDE=0 (localLights quality 'medium', never 'high') and directional mips reactivate.
      e.graphics.preset = 'high'
      await new Promise((resolve) => {
        const waitApply = () => (!e.graphics.applying ? resolve() : requestAnimationFrame(waitApply))
        requestAnimationFrame(waitApply)
      })
      const highStart = e.frames
      await new Promise((resolve) => {
        const tick = () => (e.frames - highStart >= 15 ? resolve() : requestAnimationFrame(tick))
        requestAnimationFrame(tick)
      })
      const highLightQuality = e.march?.localLights?.stats?.quality ?? null
      const highMipBuilt = e.world?.paged?.stats?.cascadeMips?.sectorsBuilt ?? 0
      return {
        minScale,
        minFloor,
        minMipSlots,
        minMipDispatches,
        minMipBuilt,
        highLightQuality,
        highMipBuilt,
        faults: Array.isArray(e.gpu?.faults) ? e.gpu.faults.length : (e.gpu?.faults?.count ?? 0),
      }
    })
    check(minRes.minFloor >= 0.9 - 1e-6 && minRes.minScale >= 0.9 - 1e-6,
      `Phone min holds >= 0.90 crisp floor even after upscaler.preset='performance' (floor=${minRes.minFloor}, scale=${minRes.minScale})`)
    check(minRes.minMipSlots > 0 && minRes.minMipDispatches === 0 && minRes.minMipBuilt === 0,
      `Phone min runs zero GpuCascadeMips dispatches while mipMode=0 (slots=${minRes.minMipSlots}, dispatches=${minRes.minMipDispatches}, built=${minRes.minMipBuilt})`)
    check(minRes.highLightQuality === 'medium',
      `Phone high uses medium local-light quality (LOCAL_OCCLUDE=0, got ${minRes.highLightQuality})`)
    check(minRes.highMipBuilt > 0,
      `Switching phone min -> high reactivates GpuCascadeMips and builds directional mips (built=${minRes.highMipBuilt})`)
    check(minRes.faults === 0 && pageErrors.length === 0,
      `Zero WebGPU faults (${minRes.faults}) and zero page errors (${pageErrors.length}) on phone min/high check`)
    await ctx.close()
  }
} finally {
  await browser.close()
  server.stop()
}

console.log(failures.length ? `\ngovernor-upscaler-gpu: ${failures.length} failed` : '\ngovernor-upscaler-gpu: all checks passed')
process.exit(failures.length ? 1 : 0)
