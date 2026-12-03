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
  const scanner = dialog?.querySelector('.rp-scanner')
  const text = scanner?.textContent ?? ''
  const rect = scanner?.getBoundingClientRect()
  return {
    open: Boolean(dialog?.open),
    visible: Boolean(rect && rect.width > 0 && rect.height > 0),
    text,
  }
})
check(
  scannerCheck.open &&
  scannerCheck.visible &&
  scannerCheck.text.includes('City Scanner') &&
  scannerCheck.text.includes('Mission District') &&
  scannerCheck.text.includes('2 witness hops') &&
  scannerCheck.text.includes('Waymo convoy detours around collapsed brick awning'),
  `#radio-picker City Scanner populated by radio.receiveBulletin (${scannerCheck.text.slice(0, 120)})`,
)
await p.click('#radio-picker .rp-close')

// Final zero-fault check after full exercise.
const endFaults = await p.evaluate(() => globalThis.engine?.gpu?.faults ?? [])
check(endFaults.length === 0, `0 WebGPU device faults after full run (got ${endFaults.length}${endFaults.length ? `: ${endFaults[0]}` : ''})`)
check(consoleErrors.length === 0, `0 console errors after full run (got ${consoleErrors.length}${consoleErrors.length ? `: ${consoleErrors[0]}` : ''})`)
check(pageErrors.length === 0, `0 page errors after full run (got ${pageErrors.length}${pageErrors.length ? `: ${pageErrors[0]}` : ''})`)

await finish('pillars-live')
