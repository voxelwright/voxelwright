// Live headless Chrome WebGPU end-to-end check for all 11 pillars wired on `/city` (#601):
//   1. `/city` boots cleanly with 0 console errors, 0 page errors, and 0 WebGPU device faults.
//   2. `pillarsUi` remains strictly hidden at idle (zero DOM overlap over viewport / player body).
//   3. `engine.captureBuffers()` returns valid linear scene + surfaceAux + velocity + vis0 buffer metrics.
//   4. Live look-theme switching (`natural` -> `spiderverse` -> `blueprint` -> `noir` -> `natural`)
//      visibly updates rendered swapchain output and returns cleanly to `natural` with 0 faults.
//   5. `radio.receiveBulletin(...)` populates the City Scanner inside `#radio-picker`.
import { shotBuffer, start, still } from './kit.mjs'

const { city, check, finish } = await start()

const consoleErrors = []
const pageErrors = []

const p = await city('', { size: [1280, 720], dpr: 1 })
p.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text())
})
p.on('pageerror', (e) => {
  pageErrors.push(e.message)
})

// Wait for the initial city scene around the eye to build and present steady frames.
await still(p, { limit: 120_000 })

const waitFrames = (count = 3) => p.evaluate((n) => new Promise((done) => {
  const e = globalThis.engine
  if (typeof e?.watch === 'function' && !e.resting) {
    let seen = 0
    let off = () => {}
    const timer = setTimeout(() => { off(); done() }, 4000)
    off = e.watch(() => {
      if (++seen >= n) { off(); clearTimeout(timer); done() }
    })
  } else {
    let left = n
    const tick = () => { if (--left <= 0) done(); else requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  }
}), count)

await waitFrames(4)

// 1. Live pillars surface & zero boot faults.
const bootState = await p.evaluate(() => {
  const e = globalThis.engine
  return {
    hasPillars: Boolean(e?.pillars),
    hasCaptureBuffers: typeof e?.captureBuffers === 'function',
    lookTheme: e?.march?.lookTheme ?? null,
    faults: e?.gpu?.faults?.length ?? -1,
    hasAcoustics: Boolean(e?.pillars?.acoustics),
    hasContraptions: Boolean(e?.pillars?.contraptions),
  }
})
check(bootState.hasPillars && bootState.hasCaptureBuffers, 'pillars loop and live captureBuffers hook mounted on globalThis.engine')
check(bootState.lookTheme === 'natural', `default lookTheme starts at natural (got ${bootState.lookTheme})`)
check(bootState.faults === 0, `0 WebGPU device faults on boot (got ${bootState.faults})`)
check(consoleErrors.length === 0 && pageErrors.length === 0, `0 console/page errors on boot (console=${consoleErrors.length}, page=${pageErrors.length})`)

// 2. `pillarsUi` remains strictly hidden at idle (zero DOM overlap over viewport or player body).
const idleUi = await p.evaluate(() => {
  const root = document.querySelector('.pillars')
  if (!root) return { found: false }
  const cs = getComputedStyle(root)
  const rect = root.getBoundingClientRect()
  const visibleKids = [...root.querySelectorAll('section, dialog, button, div')].filter((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
  }).length
  return {
    found: true,
    hidden: root.hidden,
    display: cs.display,
    width: rect.width,
    height: rect.height,
    visibleKids,
    uiVisible: Boolean(globalThis.engine?.pillars?.uiVisible),
  }
})
check(
  idleUi.found && idleUi.hidden === true && idleUi.display === 'none' && idleUi.width === 0 && idleUi.height === 0 && idleUi.visibleKids === 0 && !idleUi.uiVisible,
  `pillarsUi strictly hidden at idle with zero DOM footprint (${JSON.stringify(idleUi)})`,
)

// 3. `engine.captureBuffers()` returns valid buffer metrics.
const bufMetrics = await p.evaluate(async () => {
  const frame = await globalThis.engine.captureBuffers()
  if (!frame) return { ok: false, reason: 'null capture' }
  const pxCount = frame.width * frame.height
  const expectedSamples = pxCount * 9
  let finiteCount = 0
  let sumLum = 0
  let nonZeroAlbedo = 0
  const stride = Math.max(1, Math.floor(pxCount / 4096))
  let sampled = 0
  for (let i = 0; i < pxCount; i += stride) {
    const o = i * 9
    const r = frame.samples[o], g = frame.samples[o + 1], b = frame.samples[o + 2]
    const ar = frame.samples[o + 3], ag = frame.samples[o + 4], ab = frame.samples[o + 5]
    const vx = frame.samples[o + 7], vy = frame.samples[o + 8]
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(vx) && Number.isFinite(vy)) {
      finiteCount++
      sumLum += 0.2126 * r + 0.7152 * g + 0.0722 * b
      if (ar + ag + ab > 0.01) nonZeroAlbedo++
    }
    sampled++
  }
  let vis0Hits = 0
  if (frame.vis0?.values) {
    for (let i = 0; i < pxCount; i += stride) {
      const w = frame.vis0.values[i * 4 + 3]
      if (((w >>> 23) & 1) !== 0) vis0Hits++
    }
  }
  return {
    ok: true,
    width: frame.width,
    height: frame.height,
    samplesLen: frame.samples.length,
    expectedSamples,
    sampled,
    finiteCount,
    meanLum: sampled ? sumLum / sampled : 0,
    nonZeroAlbedo,
    vis0Kind: frame.vis0?.kind ?? null,
    vis0Len: frame.vis0?.values?.length ?? 0,
    vis0Hits,
  }
})
check(
  bufMetrics.ok &&
  bufMetrics.width > 0 &&
  bufMetrics.height > 0 &&
  bufMetrics.samplesLen === bufMetrics.expectedSamples &&
  bufMetrics.finiteCount === bufMetrics.sampled &&
  bufMetrics.meanLum > 0.01 &&
  bufMetrics.vis0Kind === 'packed' &&
  bufMetrics.vis0Len === bufMetrics.width * bufMetrics.height * 4 &&
  bufMetrics.vis0Hits > 0,
  `engine.captureBuffers() returned valid metrics (${bufMetrics.width}x${bufMetrics.height}, meanLum=${bufMetrics.meanLum?.toFixed(3)}, vis0Hits=${bufMetrics.vis0Hits}/${bufMetrics.sampled})`,
)

// 4. Live look-theme switch (`natural` -> `spiderverse` -> `blueprint` -> `noir` -> `natural`).
const sampleCanvas = async () => {
  const png = (await shotBuffer(p, { requireCanvas: true })).toString('base64')
  return p.evaluate(async (b64) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
    const W = 128, H = 72
    const ctx = new OffscreenCanvas(W, H).getContext('2d')
    ctx.drawImage(bmp, 0, 0, W, H)
    bmp.close?.()
    const d = ctx.getImageData(0, 0, W, H).data
    const pixels = new Array(W * H * 3)
    let rSum = 0, gSum = 0, bSum = 0, chromaSum = 0
    for (let i = 0, o = 0; i < d.length; i += 4, o += 3) {
      const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
      pixels[o] = r; pixels[o + 1] = g; pixels[o + 2] = b
      rSum += r; gSum += g; bSum += b
      chromaSum += Math.max(r, g, b) - Math.min(r, g, b)
    }
    const n = W * H
    return { pixels, rgb: [rSum / n, gSum / n, bSum / n], chroma: chromaSum / n }
  }, png)
}

const mad = (a, b) => {
  let sum = 0
  for (let i = 0; i < a.pixels.length; i++) sum += Math.abs(a.pixels[i] - b.pixels[i])
  return sum / a.pixels.length
}

// Keep camera still while cycling themes so pixel differences come strictly from the look pipeline.
const themeSequence = ['natural', 'spiderverse', 'blueprint', 'noir', 'natural']
const captures = []
for (const theme of themeSequence) {
  const applied = await p.evaluate((t) => globalThis.engine.pillars.setLookTheme(t, false), theme)
  check(applied === theme, `setLookTheme('${theme}') applied cleanly`)
  await waitFrames(4)
  const cap = await sampleCanvas()
  captures.push({ theme, ...cap })
}

const [capNatural0, capSpider, capBlueprint, capNoir, capNatural1] = captures
const diffSpider = mad(capNatural0, capSpider)
const diffBlueprint = mad(capNatural0, capBlueprint)
const diffNoir = mad(capNatural0, capNoir)
const diffReturn = mad(capNatural0, capNatural1)

check(diffSpider > 0.015, `spiderverse visibly changes frame vs natural (MAD=${diffSpider.toFixed(4)})`)
check(diffBlueprint > 0.04, `blueprint visibly changes frame vs natural (MAD=${diffBlueprint.toFixed(4)}, rgb=${capBlueprint.rgb.map((v) => v.toFixed(2)).join(',')})`)
check(diffNoir > 0.02 && capNoir.chroma < capNatural0.chroma, `noir visibly changes frame and lowers chroma (MAD=${diffNoir.toFixed(4)}, chroma ${capNatural0.chroma.toFixed(3)} -> ${capNoir.chroma.toFixed(3)})`)
check(diffReturn < 0.04, `returning to natural restores baseline output (MAD=${diffReturn.toFixed(4)})`)

// 5. `radio.receiveBulletin(...)` populates the City Scanner in `#radio-picker`.
await p.waitForFunction(() => Boolean(globalThis.engine?.ears?.radio), null, { timeout: 15_000 })
await p.evaluate(() => {
  const radio = globalThis.engine.ears.radio
  radio.receiveBulletin({
    eventId: 'pillars-live-evt-1',
    district: 'Mission District',
    origin: 'Valencia St',
    hops: 2,
    headline: 'Waymo convoy detours around collapsed brick awning',
    cue: 'Breaking bulletin from Mission District!',
  })
  radio.openPicker()
})
await p.waitForSelector('#radio-picker[open] .rp-scanner', { timeout: 10_000 })
const scannerCheck = await p.evaluate(() => {
  const dialog = document.querySelector('#radio-picker')
  const body = dialog?.querySelector('.rp-body')
  const scanner = dialog?.querySelector('.rp-scanner')
  const headline = scanner?.querySelector('.rp-scanner-headline') ?? scanner?.querySelector('p:not(.rp-breaking)')
  const text = scanner?.textContent ?? ''
  const dialogRect = dialog?.getBoundingClientRect()
  const bodyRect = body?.getBoundingClientRect()
  const scannerRect = scanner?.getBoundingClientRect()
  const headlineRect = headline?.getBoundingClientRect()
  return {
    open: Boolean(dialog?.open),
    visible: Boolean(scannerRect && scannerRect.width > 0 && scannerRect.height > 0),
    headlineFound: Boolean(headline),
    headlineClientHeight: headline?.clientHeight ?? 0,
    headlineInView: Boolean(
      headlineRect && dialogRect && bodyRect &&
      headlineRect.width > 0 &&
      headlineRect.height > 0 &&
      headlineRect.top >= bodyRect.top - 1 &&
      headlineRect.bottom <= bodyRect.bottom + 1 &&
      headlineRect.top >= dialogRect.top - 1 &&
      headlineRect.bottom <= dialogRect.bottom + 1,
    ),
    text,
  }
})
check(
  scannerCheck.open &&
  scannerCheck.visible &&
  scannerCheck.headlineFound &&
  scannerCheck.headlineClientHeight > 0 &&
  scannerCheck.headlineInView &&
  scannerCheck.text.includes('City Scanner') &&
  scannerCheck.text.includes('Mission District') &&
  scannerCheck.text.includes('2 witness hops') &&
  scannerCheck.text.includes('Waymo convoy detours around collapsed brick awning'),
  `#radio-picker City Scanner headline cleanly visible without clipping (clientHeight=${scannerCheck.headlineClientHeight}, inView=${scannerCheck.headlineInView}, text=${scannerCheck.text.slice(0, 120)})`,
)
await p.click('#radio-picker .rp-close')

// 6. Creation/Clay sub-bar hotkey (`Shift+B`) opens cleanly ABOVE bottom HUD controls with zero overlap, and `Shift+L` cycles looks.
await p.keyboard.press('Shift+KeyB')
await p.waitForSelector('.pillars:not([hidden]) section.tools:not([hidden])', { timeout: 5_000 })
const clayOverlap = await p.evaluate(() => {
  const bar = document.querySelector('.pillars section.tools')
  const barRect = bar?.getBoundingClientRect()
  const bakeBtn = [...(bar?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Bake')
  const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  const targets = ['#tools', '.bar', '#ask', '[data-panel="wand-take"]', '#wand', '#minimap']
  const hits = []
  if (barRect) {
    for (const sel of targets) {
      for (const el of document.querySelectorAll(sel)) {
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        if (intersects(barRect, r)) {
          hits.push({ sel, bar: [Math.round(barRect.left), Math.round(barRect.top), Math.round(barRect.right), Math.round(barRect.bottom)], el: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] })
        }
      }
    }
  }
  return {
    visible: Boolean(barRect && barRect.width > 0 && barRect.height > 0),
    withinViewport: Boolean(barRect && barRect.left >= 0 && barRect.top >= 0 && barRect.right <= innerWidth && barRect.bottom <= innerHeight),
    bakePrimary: Boolean(bakeBtn?.classList.contains('primary')),
    hits,
  }
})
check(
  clayOverlap.visible && clayOverlap.withinViewport && clayOverlap.bakePrimary && clayOverlap.hits.length === 0,
  `Clay creation sub-bar opens via Shift+B with Voxelmorphism styling and zero HUD overlap (${JSON.stringify(clayOverlap)})`,
)
await p.keyboard.press('Shift+KeyB')
const hiddenAgain = await p.evaluate(() => Boolean(document.querySelector('.pillars')?.hidden))
check(hiddenAgain, 'Shift+B toggles Clay creation sub-bar cleanly back to hidden')

await p.keyboard.press('Shift+KeyL')
const afterShiftL = await p.evaluate(() => ({
  theme: globalThis.engine?.march?.lookTheme ?? null,
  notice: document.querySelector('#notices')?.textContent ?? '',
}))
check(
  afterShiftL.theme === 'spiderverse' && afterShiftL.notice.includes('Spider-Verse'),
  `Shift+L cycles look theme to spiderverse with HUD toast (theme=${afterShiftL.theme}, notice="${afterShiftL.notice.trim()}")`,
)
await p.evaluate(() => globalThis.engine.pillars.setLookTheme('natural', false))

// 7. `Shift+K` opens Voxelmorphism World Snapshot modal, and hotkeys are ignored while `<dialog open>` is active.
await p.keyboard.press('Shift+KeyK')
await p.waitForSelector('.pillars dialog[open]', { timeout: 5_000 })
await p.keyboard.press('Shift+KeyL')
const modalCheck = await p.evaluate(() => {
  const dlg = document.querySelector('.pillars dialog[open]')
  const actions = dlg?.querySelector('.pillars-actions')
  const btns = [...(dlg?.querySelectorAll('button') ?? [])]
  const primaryLabels = btns.filter((b) => b.classList.contains('primary')).map((b) => b.textContent?.trim())
  const cs = actions ? getComputedStyle(actions) : null
  return {
    open: Boolean(dlg?.open),
    gapPx: cs ? parseFloat(cs.columnGap || cs.gap || '0') : 0,
    primaryLabels,
    themeWhileModalOpen: globalThis.engine?.march?.lookTheme ?? null,
  }
})
check(
  modalCheck.open &&
  modalCheck.gapPx >= 8 &&
  modalCheck.primaryLabels.includes('Copy link') &&
  modalCheck.primaryLabels.includes('Drop snapshot portal') &&
  modalCheck.themeWhileModalOpen === 'natural',
  `Shift+K opens styled World Snapshot modal and blocks Shift+L while open (${JSON.stringify(modalCheck)})`,
)
await p.click('.pillars dialog[open] button:has-text("Close")')
const closedAfterModal = await p.evaluate(() => Boolean(document.querySelector('.pillars')?.hidden))
check(closedAfterModal, 'Closing World Snapshot modal returns .pillars to hidden')

// Final zero-fault check after full exercise.
const endFaults = await p.evaluate(() => globalThis.engine?.gpu?.faults ?? [])
check(endFaults.length === 0, `0 WebGPU device faults after full run (got ${endFaults.length}${endFaults.length ? `: ${endFaults[0]}` : ''})`)
check(consoleErrors.length === 0, `0 console errors after full run (got ${consoleErrors.length}${consoleErrors.length ? `: ${consoleErrors[0]}` : ''})`)
check(pageErrors.length === 0, `0 page errors after full run (got ${pageErrors.length}${pageErrors.length ? `: ${pageErrors[0]}` : ''})`)

await finish('pillars-live')
