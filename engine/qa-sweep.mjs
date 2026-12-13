#!/usr/bin/env node
// Native AAA collect-all QA mega-sweep for Voxelwright (#255).
// Built directly on engine/test/kit.mjs, engine/page/recorder.ts, and Playwright Chrome WebGPU
// (zero third-party QA tools). Cooperates with kit.mjs GPU turn arbitration, runs all 10 scenarios
// in collect-all mode across requested viewports, enforces global invariants, captures composite
// DOM+WebGPU milestone and anomaly PNGs, and emits qa-report.json, summary.md, and labeled
// 4-column contact sheets (contact-sheet-<viewport>.png).
//
//   node engine/qa-sweep.mjs [--target city|sf|world] [--dist DIR]
//                            [--viewports desktop,iphone-portrait,iphone-landscape]
//                            [--out DIR] [--soak-s 4] [--scenarios all|1,2,...]
//                            [--inbox DIR] [--headed]
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, chrome, has, here, quiet, realmShot, serve, still, timed, turn } from './test/kit.mjs'
import { plain } from './player/serve.mjs'
import { createInboxRoutes } from './inbox.mjs'
import { scanInbox } from './scan.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const VIEWPORTS = {
  desktop: {
    name: 'desktop',
    width: 1280,
    height: 720,
    dpr: 1,
    phone: false,
    safe: { top: 0, right: 0, bottom: 0, left: 0 },
  },
  'iphone-portrait': {
    name: 'iphone-portrait',
    width: 390,
    height: 844,
    dpr: 3,
    phone: true,
    safe: { top: 59, right: 0, bottom: 34, left: 0 },
  },
  'iphone-landscape': {
    name: 'iphone-landscape',
    width: 844,
    height: 390,
    dpr: 3,
    phone: true,
    safe: { top: 0, right: 59, bottom: 21, left: 59 },
  },
}

const VALID_VEHICLE_CONTROLS = ['drive', 'ride', 'fly', 'hover']

/**
 * Captures a composite full-viewport PNG (DOM HUD + presented WebGPU canvas via kit.mjs realmShot)
 * and evaluates pixel entropy (luminance mean, std-dev) + delta against the prior frame buffer.
 */
async function captureComposite(page, filePath, prevThumb = null) {
  const holdId = await page.evaluate(() => globalThis.engine?.recorder?.beginHold?.('captureComposite') ?? null).catch(() => null)
  try {
    let compositeOk = true
    let compositeError = null
    try {
      await realmShot(page, filePath)
    } catch (err) {
      compositeOk = false
      compositeError = err instanceof Error ? err.message : String(err)
      await page.screenshot({ path: filePath }).catch(() => {})
    }
    const pngBytes = existsSync(filePath) ? readFileSync(filePath) : null
    if (!pngBytes) {
      return {
        path: filePath,
        compositeOk: false,
        compositeError: compositeError || 'screenshot missing on disk',
        mean: 0,
        std: 0,
        blank: true,
        delta: null,
        thumb: null,
      }
    }
    const b64 = pngBytes.toString('base64')
    const metrics = await page.evaluate(async ({ b64, prev }) => {
      const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob()
      const bmp = await createImageBitmap(blob)
      const w = 96, h = 54
      const oc = new OffscreenCanvas(w, h)
      const ctx = oc.getContext('2d')
      ctx.drawImage(bmp, 0, 0, w, h)
      const d = ctx.getImageData(0, 0, w, h).data
      const n = w * h
      let sum = 0, sumSq = 0
      const thumb = new Array(n)
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const l = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255
        thumb[p] = Math.round(l * 255)
        sum += l
        sumSq += l * l
      }
      const mean = sum / n
      const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean))
      let delta = null
      if (Array.isArray(prev) && prev.length === n) {
        let diff = 0
        for (let p = 0; p < n; p++) diff += Math.abs(thumb[p] - prev[p]) / 255
        delta = diff / n
      }
      bmp.close()
      return { mean, std, delta, thumb, width: bmp.width, height: bmp.height }
    }, { b64, prev: prevThumb }).catch(() => ({ mean: 0, std: 0, delta: null, thumb: null, width: 0, height: 0 }))

    const blank = !compositeOk || metrics.std < 0.015 || metrics.mean < 0.012
    return {
      path: filePath,
      compositeOk,
      compositeError,
      mean: Math.round(metrics.mean * 1000) / 1000,
      std: Math.round(metrics.std * 1000) / 1000,
      blank,
      delta: metrics.delta !== null ? Math.round(metrics.delta * 10000) / 10000 : null,
      thumb: metrics.thumb,
    }
  } finally {
    if (holdId !== null) {
      await page.evaluate((id) => globalThis.engine?.recorder?.endHold?.(id), holdId).catch(() => {})
    }
  }
}

/**
 * Renders a crisp 4-column labeled contact sheet PNG via an offscreen headless browser 2D canvas.
 * Zero external image libraries required; exact grid alignment with status/FPS/scenario headers.
 */
async function renderContactSheet(browser, tiles, { viewportName, target, outPath, summaryLine }) {
  const cols = 4
  const rows = Math.max(1, Math.ceil(tiles.length / cols))
  const pad = 16
  const gap = 14
  const bannerH = 64
  const cardHeadH = 44
  const isPortrait = viewportName === 'iphone-portrait'
  const thumbW = isPortrait ? 240 : 340
  const thumbH = isPortrait ? 360 : 200
  const cardW = thumbW
  const cardH = cardHeadH + thumbH
  const canvasW = pad * 2 + cols * cardW + (cols - 1) * gap
  const canvasH = bannerH + pad * 2 + rows * cardH + (rows - 1) * gap

  const encodedTiles = tiles.map((t) => ({
    label: t.label,
    sub: t.sub,
    status: t.status,
    fps: t.fps,
    anomalies: t.anomalies,
    dataUrl: existsSync(t.path) ? `data:image/png;base64,${readFileSync(t.path).toString('base64')}` : null,
  }))

  const ctx = await browser.newContext({ viewport: { width: Math.min(1600, canvasW), height: Math.min(1200, canvasH) }, deviceScaleFactor: 1 })
  try {
    const page = await ctx.newPage()
    const sheetB64 = await page.evaluate(async (cfg) => {
      const { cols, pad, gap, bannerH, cardHeadH, thumbW, thumbH, cardW, cardH, canvasW, canvasH, viewportName, target, summaryLine, encodedTiles } = cfg
      const canvas = document.createElement('canvas')
      canvas.width = canvasW
      canvas.height = canvasH
      const g = canvas.getContext('2d')

      // Background
      g.fillStyle = '#0d1117'
      g.fillRect(0, 0, canvasW, canvasH)

      // Top header banner
      g.fillStyle = '#161b22'
      g.fillRect(0, 0, canvasW, bannerH)
      g.fillStyle = '#30363d'
      g.fillRect(0, bannerH - 1, canvasW, 1)

      g.fillStyle = '#f0f6fc'
      g.font = '700 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      g.fillText(`VOXELWRIGHT QA SWEEP  ·  ${target.toUpperCase()}  ·  ${viewportName}`, pad, 28)
      g.fillStyle = '#8b949e'
      g.font = '500 13px ui-monospace, SFMono-Regular, Menlo, monospace'
      g.fillText(summaryLine, pad, 50)

      const badgeColor = (st) => {
        if (st === 'PASS') return { bg: '#1b4721', fg: '#56d364', border: '#2ea043' }
        if (st === 'WARN') return { bg: '#4d3800', fg: '#f2cc60', border: '#d29922' }
        if (st === 'ANOM') return { bg: '#5a1e24', fg: '#ff7b72', border: '#f85149' }
        return { bg: '#5a1a1a', fg: '#ff7b72', border: '#da3633' }
      }

      for (let i = 0; i < encodedTiles.length; i++) {
        const t = encodedTiles[i]
        const col = i % cols
        const row = Math.floor(i / cols)
        const x = pad + col * (cardW + gap)
        const y = bannerH + pad + row * (cardH + gap)
        const bc = badgeColor(t.status)

        // Card container
        g.fillStyle = '#161b22'
        g.fillRect(x, y, cardW, cardH)
        g.strokeStyle = t.status === 'PASS' ? '#30363d' : bc.border
        g.lineWidth = t.status === 'PASS' ? 1 : 2
        g.strokeRect(x + 0.5, y + 0.5, cardW - 1, cardH - 1)

        // Card header bar
        g.fillStyle = '#1c2128'
        g.fillRect(x + 1, y + 1, cardW - 2, cardHeadH - 1)

        // Status pill
        g.fillStyle = bc.bg
        g.fillRect(x + 8, y + 8, 48, 20)
        g.strokeStyle = bc.border
        g.lineWidth = 1
        g.strokeRect(x + 8.5, y + 8.5, 47, 19)
        g.fillStyle = bc.fg
        g.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        g.fillText(t.status, x + 15, y + 22)

        // Scenario label
        g.fillStyle = '#e6edf3'
        g.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif'
        g.fillText(String(t.label).slice(0, 34), x + 64, y + 21)

        // Subline (FPS / anomalies / milestone)
        g.fillStyle = '#8b949e'
        g.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        const metaText = `${t.sub}  |  ${t.fps ?? '-'} fps  |  anom:${t.anomalies ?? 0}`
        g.fillText(metaText.slice(0, 46), x + 8, y + 38)

        // Thumbnail image (aspect-preserving letterbox fit)
        const ix = x + 1, iy = y + cardHeadH, iw = cardW - 2, ih = thumbH - 1
        g.fillStyle = '#090c10'
        g.fillRect(ix, iy, iw, ih)
        if (t.dataUrl) {
          try {
            const img = new Image()
            img.src = t.dataUrl
            await img.decode()
            const s = Math.min(iw / img.naturalWidth, ih / img.naturalHeight)
            const dw = Math.round(img.naturalWidth * s)
            const dh = Math.round(img.naturalHeight * s)
            const dx = ix + Math.floor((iw - dw) / 2)
            const dy = iy + Math.floor((ih - dh) / 2)
            g.drawImage(img, dx, dy, dw, dh)
          } catch {
            g.fillStyle = '#f85149'
            g.font = '600 12px ui-monospace, monospace'
            g.fillText('IMAGE DECODE ERROR', ix + 12, iy + 24)
          }
        } else {
          g.fillStyle = '#f85149'
          g.font = '600 12px ui-monospace, monospace'
          g.fillText('MISSING SCREENSHOT', ix + 12, iy + 24)
        }
      }
      return canvas.toDataURL('image/png').split(',')[1]
    }, { cols, pad, gap, bannerH, cardHeadH, thumbW, thumbH, cardW, cardH, canvasW, canvasH, viewportName, target, summaryLine, encodedTiles })
    writeFileSync(outPath, Buffer.from(sheetB64, 'base64'))
    return { path: outPath, width: canvasW, height: canvasH, tiles: encodedTiles.length }
  } finally {
    await ctx.close()
  }
}

/**
 * The world's own canvas (no HUD) as luminance and brightest channel, 0 to 255 a pixel, and its mean colour, resampled so that a unit of
 * the view's tangent is `pxPerTan` pixels: a picture's measure is then the same on a phone as on a desktop. `box`
 * (tangents from the middle of the view: right and up positive) takes a part of it, `pad` pixels wider each way.
 */
async function worldPixels(page, { pxPerTan, box = null, pad = 0 }) {
  return page.evaluate(async ({ pxPerTan, box, pad }) => {
    const e = globalThis.engine
    const holdId = e.recorder?.beginHold?.('worldPixels') ?? null
    try {
      const canvas = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      await new Promise((done) => requestAnimationFrame(done))
      const picture = new Image()
      picture.src = canvas.toDataURL('image/png')
      await picture.decode()
      const tanHalf = e.view().tanHalf, k = (pxPerTan * 2 * tanHalf) / canvas.height
      const W = Math.round(canvas.width * k), H = Math.round(canvas.height * k)
      const oc = new OffscreenCanvas(W, H), ctx = oc.getContext('2d', { willReadFrequently: true })
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(picture, 0, 0, W, H)
      const x0 = box ? Math.max(0, Math.round(W / 2 + box.right[0] * pxPerTan) - pad) : 0
      const x1 = box ? Math.min(W, Math.round(W / 2 + box.right[1] * pxPerTan) + pad) : W
      const y0 = box ? Math.max(0, Math.round(H / 2 - box.up[1] * pxPerTan) - pad) : 0
      const y1 = box ? Math.min(H, Math.round(H / 2 - box.up[0] * pxPerTan) + pad) : H
      const w = x1 - x0, h = y1 - y0
      if (w < 1 || h < 1) return { w: 0, h: 0, luma: [], peak: [], mean: [0, 0, 0] }
      const d = ctx.getImageData(x0, y0, w, h).data
      const luma = new Array(w * h), peak = new Array(w * h), mean = [0, 0, 0]
      for (let i = 0, q = 0; i < d.length; i += 4, q++) {
        luma[q] = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114)
        peak[q] = Math.max(d[i], d[i + 1], d[i + 2])
        mean[0] += d[i]; mean[1] += d[i + 1]; mean[2] += d[i + 2]
      }
      return { w, h, luma, peak, mean: mean.map((v) => Math.round((v / (w * h)) * 10) / 10) }
    } finally {
      if (holdId !== null) e.recorder?.endHold?.(holdId)
    }
  }, { pxPerTan, box, pad })
}

/**
 * The share of a picture's pixels (inside `pad`) that stand out from the median of the 7 by 7 round them by more than
 * `by` levels: dashes and speckle, a pixel or two wide, on a face that should be one tone. A soft shadow or a slow
 * gradient across the face gives none.
 */
export function speckleShare({ w, h, luma }, pad = 3, by = 14) {
  let out = 0, all = 0
  const win = new Array(49)
  for (let y = pad; y < h - pad; y++) for (let x = pad; x < w - pad; x++) {
    let n = 0
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) win[n++] = luma[(y + dy) * w + x + dx]
    win.sort((a, b) => a - b)
    if (Math.abs(luma[y * w + x] - win[24]) > by) out++
    all++
  }
  return all ? out / all : 0
}

/** The largest patch of joined pixels no channel of which is over `under`, as a share of the picture: a hole of pure black. */
export function blackIsland({ w, h, peak }, under = 8) {
  const seen = new Uint8Array(w * h)
  let most = 0, at = null
  const stack = []
  for (let i = 0; i < w * h; i++) {
    if (seen[i] || peak[i] > under) continue
    let size = 0, sx = 0, sy = 0
    stack.push(i); seen[i] = 1
    while (stack.length) {
      const q = stack.pop(), x = q % w, y = (q - x) / w
      size++; sx += x; sy += y
      if (x > 0 && !seen[q - 1] && peak[q - 1] <= under) { seen[q - 1] = 1; stack.push(q - 1) }
      if (x < w - 1 && !seen[q + 1] && peak[q + 1] <= under) { seen[q + 1] = 1; stack.push(q + 1) }
      if (y > 0 && !seen[q - w] && peak[q - w] <= under) { seen[q - w] = 1; stack.push(q - w) }
      if (y < h - 1 && !seen[q + w] && peak[q + w] <= under) { seen[q + w] = 1; stack.push(q + w) }
    }
    if (size > most) { most = size; at = [Math.round((sx / size / w) * 100) / 100, Math.round((sy / size / h) * 100) / 100] }
  }
  return { share: w * h ? most / (w * h) : 0, pixels: most, at }
}

/**
 * After the eye is put somewhere else. `still` alone passes at once there: the world has not yet asked for the new
 * place's sectors (#255: the viaduct's picture was taken half a second after the move, of a world that asked for
 * 1648 sectors half a second later, and a charcoal building stood in it as a plain black slab). Waits for the world
 * to ask (a second and a half at most, for a place it holds already), then until it is still.
 */
async function arrive(page, limit = 35_000) {
  await page.waitForFunction(() => globalThis.engine.world.stats.wanted > 0, null, { timeout: 1500 }).catch(() => {})
  await still(page, { limit }).catch(() => {})
}

/** The most of a daytime picture one patch of pure black may be: over it, something is unlit or not there (#255). */
const BLACK_ISLAND_MOST = 0.002
async function blackHole(page, check, where) {
  const hole = blackIsland(await worldPixels(page, { pxPerTan: 300 }))
  check(hole.share <= BLACK_ISLAND_MOST, `no patch of pure black in the world by day, ${where} (largest ${(hole.share * 100).toFixed(3)}% of the picture${hole.at ? ` at ${hole.at.join(', ')}` : ''}; at most ${BLACK_ISLAND_MOST * 100}%)`)
}

/**
 * #255: the Transamerica Pyramid's north-west face from a fixed eye 60 m over Columbus Ave, 430 m off, where it is
 * cells of 1.6 m turned from the grid: steps, whose risers took the afternoon sun their wall did not, and the face
 * was striped down its height. The eye flies, so no body is in the picture. `face` is a box well inside that face
 * (tangents of the view). Returns the share of it that is dashes or speckle, in the light as it is (scenario 8: the
 * realm's own afternoon, which cannot be put back from here once an hour is set), or at each of `hours` (scenario
 * 10, last of the sweep, where the hour is set already): 14:00 has the face in shade and its risers lit, 15:30 both
 * lit, and there the stripes are strong on every viewport.
 */
const PYRAMID_EYE = { x: 52308, y: 60, z: 66502, yaw: 2.2, pitch: 0.12 }
const PYRAMID_FACE = { right: [0.0647, 0.0893], up: [0.0585, 0.197] }
const PYRAMID_SPECKLE_MOST = 0.018
async function pyramidSpeckle(page, hours = [null]) {
  await page.evaluate((eye) => {
    const e = globalThis.engine
    if (e.alive.riding) e.alive.mount(null)
    if (e.me.on) e.me.walk(false)
    Object.assign(e.pose, eye)
  }, PYRAMID_EYE)
  await arrive(page)
  const shares = []
  for (const hour of hours) {
    if (hour !== null) await page.evaluate((h) => { globalThis.engine.hour = h }, hour)
    await sleep(400)
    await still(page, { sun: true, limit: 20_000 }).catch(() => {})
    await sleep(1800)
    shares.push(Math.round(speckleShare(await worldPixels(page, { pxPerTan: 650, box: PYRAMID_FACE, pad: 3 })) * 10000) / 10000)
  }
  return shares
}

/** Collects a compact snapshot of live engine health, FPS, memory, and anomalies. */
async function readTelemetry(page) {
  return page.evaluate(() => {
    const e = globalThis.engine
    if (!e) return { ready: false }
    const mem = performance.memory
      ? {
          usedMb: Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10,
          totalMb: Math.round((performance.memory.totalJSHeapSize / 1048576) * 10) / 10,
          limitMb: Math.round((performance.memory.jsHeapSizeLimit / 1048576) * 10) / 10,
        }
      : null
    return {
      ready: true,
      failedHtml: document.documentElement.dataset.failed !== undefined,
      gpuFaults: [...(e.gpu?.faults ?? [])],
      worldStats: e.world?.stats ? { ...e.world.stats } : null,
      pose: e.pose ? { x: Math.round(e.pose.x * 100) / 100, y: Math.round(e.pose.y * 100) / 100, z: Math.round(e.pose.z * 100) / 100, yaw: Math.round(e.pose.yaw * 1000) / 1000, pitch: Math.round(e.pose.pitch * 1000) / 1000 } : null,
      tool: e.tool ?? null,
      bodies: e.bodies ?? 0,
      dropping: e.dropping ?? 0,
      burning: e.burning ?? 0,
      flowing: Boolean(e.flowing),
      folkDrawn: e.folk?.drawn?.people ?? 0,
      summary: e.recorder ? e.recorder.summary() : null,
      anomalies: e.recorder ? [...e.recorder.anomalies] : [],
      mem,
    }
  }).catch((err) => ({ ready: false, evalError: err instanceof Error ? err.message : String(err) }))
}

/** Asserts that when `.vw-social-prompt` is shown, its bounding box has zero overlap with the player character's box (`N1`). */
async function checkSocialPromptClearOfBody(page, check, label) {
  const res = await page.evaluate(() => {
    const e = globalThis.engine
    const prompt = document.querySelector('[data-panel="social"] .vw-social-prompt')
    if (!prompt || prompt.hidden) return { shown: false, overlaps: [] }
    const s = getComputedStyle(prompt)
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return { shown: false, overlaps: [] }
    const pr = prompt.getBoundingClientRect()
    if (pr.width < 1 || pr.height < 1) return { shown: false, overlaps: [] }
    const bodies = e?.playHud?.parts?.() ?? (e?.playHud?.body?.() ? [e.playHud.body()] : [])
    const overlaps = []
    for (const b of bodies) {
      if (!b) continue
      const ox = Math.min(pr.right, b.right) - Math.max(pr.left, b.left)
      const oy = Math.min(pr.bottom, b.bottom) - Math.max(pr.top, b.top)
      if (ox >= 1 && oy >= 1 && ox * oy > 2) {
        overlaps.push({
          area: Math.round(ox * oy),
          pr: [Math.round(pr.left), Math.round(pr.top), Math.round(pr.right), Math.round(pr.bottom)],
          body: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)],
        })
      }
    }
    return { shown: true, overlaps }
  })
  if (res.shown) check(res.overlaps.length === 0, `${label}: social prompt clears character body box (${res.overlaps.length ? JSON.stringify(res.overlaps) : 'clean'})`)
}

/** Runs a single scenario with global invariant collection, milestone PNGs, and anomaly PNG capture. */
async function runScenario(ctx, def) {
  const { page, vp, outDir, target, soakS, globalState } = ctx
  const t0 = Date.now()
  const idxLabel = String(def.index).padStart(2, '0')
  const prefix = `${vp.name}-${idxLabel}-${def.id}`

  const netBefore = globalState.networkErrors.length
  const consoleBefore = globalState.consoleErrors.length
  const pageErrBefore = globalState.pageErrors.length
  const preState = await readTelemetry(page)
  const anomBefore = preState.anomalies?.length ?? 0
  const gpuBefore = preState.gpuFaults?.length ?? 0

  const checks = []
  const notes = []
  const shots = []
  const check = (ok, what, warnOnly = false) => {
    checks.push({ ok: Boolean(ok), what, warnOnly: Boolean(warnOnly) })
  }

  const snap = async (tag, expectMotion = false) => {
    const file = join(outDir, 'shots', `${prefix}-${tag}.png`)
    const res = await captureComposite(page, file, globalState.lastThumb)
    const frozen = expectMotion && res.delta !== null && res.delta < 0.001
    if (res.thumb) globalState.lastThumb = res.thumb
    const shotEntry = {
      tag,
      path: file,
      relPath: relative(outDir, file),
      compositeOk: res.compositeOk,
      compositeError: res.compositeError,
      mean: res.mean,
      std: res.std,
      blank: res.blank,
      delta: res.delta,
      frozen,
    }
    shots.push(shotEntry)
    if (res.blank) check(false, `visual frame non-blank at ${tag} (mean=${res.mean}, std=${res.std}, compositeOk=${res.compositeOk})`)
    if (frozen) check(false, `visual frame not frozen at ${tag} (delta=${res.delta})`, true)
    return shotEntry
  }

  let error = null
  try {
    const surfaceFailed = await page.evaluate(() => document.documentElement?.dataset?.failed === '1').catch(() => false)
    if (surfaceFailed) {
      check(false, 'WebGPU device lost / renderer failed to open')
      notes.push('aborted scenario on dead WebGPU surface')
      await snap('device-lost', false).catch(() => {})
    } else {
      await page.evaluate((name) => globalThis.engine?.recorder?.mark?.(`qa:${name}:start`), def.id).catch(() => {})
      await def.run({ page, vp, target, soakS, check, notes, snap, globalState })
      await page.evaluate((name) => globalThis.engine?.recorder?.mark?.(`qa:${name}:end`), def.id).catch(() => {})
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
    check(false, `scenario exception: ${error}`)
    await snap('exception', false).catch(() => {})
  }
  // A scenario that fails mid-way must not leak stopped time into the next one (#04's stuck Time Stop darkened #10).
  const leakedTime = await page.evaluate(() => {
    const r = globalThis.engine?.rewind
    if (!r || r.state === 'live') return null
    const was = r.state
    r.end?.()
    return was
  }).catch(() => null)
  if (leakedTime) {
    notes.push(`time was left ${leakedTime}; resumed before the next scenario`)
    await page.waitForFunction(() => globalThis.engine.rewind?.state === 'live', null, { timeout: 6000 }).catch(() => {})
  }

  const postState = await readTelemetry(page)
  const newNetworkErrors = globalState.networkErrors.slice(netBefore)
  const newConsoleErrors = globalState.consoleErrors.slice(consoleBefore)
  const newPageErrors = globalState.pageErrors.slice(pageErrBefore)
  const newAnomalies = (postState.anomalies ?? []).slice(anomBefore)
  const newGpuFaults = (postState.gpuFaults ?? []).slice(gpuBefore)

  // Capture an anomaly screenshot immediately if any high/critical anomaly or error fired during this scenario
  const severeAnoms = newAnomalies.filter((a) => a.severity === 'critical' || a.severity === 'high')
  if (severeAnoms.length > 0 || newPageErrors.length > 0 || newGpuFaults.length > 0) {
    const anomTag = severeAnoms[0]?.kind || (newGpuFaults.length ? 'gpu_fault' : 'pageerror')
    await snap(`anomaly-${anomTag}`, false).catch(() => {})
  }

  // Enforce global invariants for every scenario
  check(newPageErrors.length === 0, `zero pageerror events (${newPageErrors.length})`)
  check(newConsoleErrors.length === 0, `zero console.error events (${newConsoleErrors.length})`)
  check(newGpuFaults.length === 0 && !postState.failedHtml, `zero WebGPU faults / device loss (${newGpuFaults.length})`)
  check(newNetworkErrors.length === 0, `zero failed HTTP/network requests (${newNetworkErrors.length})`)
  const criticalAnoms = newAnomalies.filter((a) => a.severity === 'critical')
  check(criticalAnoms.length === 0, `zero critical telemetry anomalies (${criticalAnoms.length})`)
  if (severeAnoms.length > criticalAnoms.length) {
    const highList = severeAnoms.filter((a) => a.severity === 'high').map((a) => a.kind)
    check(false, `high-severity telemetry anomalies: ${[...new Set(highList)].join(', ')}`, true)
  }

  const hardFailures = checks.filter((c) => !c.ok && !c.warnOnly)
  const warnings = checks.filter((c) => !c.ok && c.warnOnly)
  const status = hardFailures.length > 0 ? 'FAIL' : warnings.length > 0 || newAnomalies.length > 0 ? 'WARN' : 'PASS'
  const fpsP50 = postState.summary?.fpsP50 ?? null
  const fpsP95 = postState.summary?.fpsP95 ?? null

  console.log(
    `  [${status.padEnd(4)}] ${vp.name} #${idxLabel} ${def.id.padEnd(28)} ` +
    `${String(Date.now() - t0).padStart(5)} ms · fps ${fpsP50 ?? '-'}/${fpsP95 ?? '-'} · ` +
    `anom:${newAnomalies.length} · err:${newPageErrors.length + newConsoleErrors.length + newNetworkErrors.length}`
  )
  for (const f of hardFailures) console.log(`         FAIL: ${f.what}`)
  for (const w of warnings) console.log(`         WARN: ${w.what}`)

  return {
    index: def.index,
    id: def.id,
    title: def.title,
    status,
    durationMs: Date.now() - t0,
    fpsP50,
    fpsP95,
    worstGapMs: postState.summary?.worstGapMs ?? null,
    memoryMb: postState.mem?.usedMb ?? null,
    bodies: postState.bodies ?? 0,
    dropping: postState.dropping ?? 0,
    checks,
    notes,
    error,
    networkErrors: newNetworkErrors,
    consoleErrors: newConsoleErrors,
    pageErrors: newPageErrors,
    gpuFaults: newGpuFaults,
    anomalies: newAnomalies,
    shots,
  }
}

/** All 10 AAA collect-all scenarios. */
const SCENARIO_DEFS = [
  {
    index: 1,
    id: 'cold-boot-ftue',
    title: 'Cold Boot / FTUE / Alpha Notice & Safe Area',
    async run({ page, vp, target, check, notes, snap }) {
      const bootInfo = await page.evaluate(() => {
        const e = globalThis.engine
        const alpha = document.querySelector('#alpha-notice')
        const alphaVisible = Boolean(alpha && !alpha.hasAttribute('hidden') && getComputedStyle(alpha).display !== 'none')
        return {
          ready: Boolean(e?.world?.stats?.ready > 0),
          sectors: e?.world?.stats?.ready ?? 0,
          hasExplore: Boolean(e?.explore),
          exploreState: e?.explore?.state ?? null,
          alphaPresent: Boolean(alpha),
          alphaVisible,
          alphaRect: alphaVisible ? alpha.getBoundingClientRect().toJSON() : null,
          viewport: [innerWidth, innerHeight],
        }
      })
      check(bootInfo.ready && bootInfo.sectors > 0, `world sectors ready (${bootInfo.sectors})`)
      if (bootInfo.alphaVisible && bootInfo.alphaRect) {
        const r = bootInfo.alphaRect
        const inSafe = r.left >= vp.safe.left - 2 && r.top >= vp.safe.top - 2 &&
          r.right <= vp.width - vp.safe.right + 2 && r.bottom <= vp.height - vp.safe.bottom + 2
        check(inSafe, `alpha notice stays inside safe area (${JSON.stringify({ r, safe: vp.safe })})`)
      } else {
        notes.push(`alpha notice not shown on ${target} target`)
      }
      await snap('boot', false)
      // Dismiss alpha notice if shown
      if (bootInfo.alphaVisible) {
        await page.locator('#alpha-notice .vx-close').click().catch(() => {})
        await sleep(250)
      }
      // On SF/world landing view, engage into playable exploration
      if (bootInfo.hasExplore && bootInfo.exploreState !== 'in') {
        await page.evaluate(() => { void globalThis.engine.explore.go() })
        const entered = await page.waitForFunction(
          () => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet,
          null,
          { timeout: 90_000 },
        ).then(() => true, () => false)
        check(entered, 'FTUE explore transition reached playable on-foot state')
        await still(page, { limit: 45_000 }).catch(() => {})
        await checkSocialPromptClearOfBody(page, check, 'ftue-engaged')
        await snap('ftue-engaged', true)
      }
    },
  },
  {
    index: 2,
    id: 'hud-responsive-audit',
    title: 'HUD & Responsive Controls Audit',
    async run({ page, vp, check, notes, snap }) {
      const audit = await page.evaluate((safe) => {
        const sel = [
          '#aim', '#hud', '#tools', '#card', '#where', '#minimap', '#ask-row', '#alpha-notice', '#notices p',
          '#realm .cue.on', '#realm .act :is(.use, .up, .down, .walks, .toolkey)', '#realm .held',
          '#realm .fold', '#realm .sky', '#realm .egg-line', '#realm .lobbies', '#realm .time-stop-pill',
          '[data-panel="social"] .vw-social-prompt', '[data-panel="social"] .vw-social-bark',
          '[data-panel="phone-trigger"]', '[data-panel="phone-toast"].show',
          '[data-panel="summon"] button', '[data-panel="drive-hud"]', '[data-panel="stunts"]',
        ].join(', ')
        const vis = [...document.querySelectorAll(sel)].filter((el) => {
          if (el.closest('[hidden]')) return false
          if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
          const b = el.getBoundingClientRect()
          return b.width > 1 && b.height > 1
        })
        const filtered = vis.filter((el) => !vis.some((o) => o !== el && o.contains(el)))
        const items = filtered.map((el) => {
          const b = el.getBoundingClientRect()
          const panel = el.closest('[data-panel]')
          const name = el.id ? `#${el.id}` : panel ? `[data-panel="${panel.dataset.panel}"]` : `.${[...el.classList].filter((c) => !c.startsWith('vx-')).slice(0, 2).join('.')}`
          return { name, left: b.left, top: b.top, right: b.right, bottom: b.bottom, reticle: el.id === 'aim', modal: el.matches('#realm .sky, #alpha-notice') }
        })
        const vw = innerWidth, vh = innerHeight
        const overlaps = []
        const safeViolations = []
        const anyModal = items.some((it) => it.modal)
        for (let i = 0; i < items.length; i++) {
          const a = items[i]
          if (a.right - a.left < 1 || a.bottom - a.top < 1) continue
          if (!a.reticle) {
            const edges = []
            let clippedOutside = false
            if (a.left < -1.5) { edges.push('clip-left'); clippedOutside = true }
            else if (safe.left > 0 && a.left < safe.left - 1.5) edges.push('safe-left')
            if (a.top < -1.5) { edges.push('clip-top'); clippedOutside = true }
            else if (safe.top > 0 && a.top < safe.top - 1.5) edges.push('safe-top')
            if (a.right > vw + 1.5) { edges.push('clip-right'); clippedOutside = true }
            else if (safe.right > 0 && a.right > vw - safe.right + 1.5) edges.push('safe-right')
            if (a.bottom > vh + 1.5) { edges.push('clip-bottom'); clippedOutside = true }
            else if (safe.bottom > 0 && a.bottom > vh - safe.bottom + 1.5) edges.push('safe-bottom')
            if (edges.length) safeViolations.push({ element: a.name, edges, clippedOutside })
          }
          for (let j = i + 1; j < items.length; j++) {
            const b = items[j]
            if (a.modal !== b.modal) continue
            if (anyModal && (a.reticle || b.reticle)) continue
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left)
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
            if (ox <= 0 || oy <= 0) continue
            const touchesReticle = Boolean(a.reticle || b.reticle)
            const area = ox * oy
            if (touchesReticle ? (ox >= 1 && oy >= 1) : (ox >= 4 && oy >= 4 && area > 16)) {
              overlaps.push({ a: a.name, b: b.name, overlapPx: Math.round(area) })
            }
          }
        }
        // Check ask-bar open & close round-trip
        const e = globalThis.engine
        let askRoundTrip = true
        if (e?.hud?.line) {
          e.hud.line.show()
          const opened = e.hud.line.open
          e.hud.line.hide()
          const closed = !e.hud.line.open
          askRoundTrip = opened && closed
        }
        return { count: items.length, overlaps, safeViolations, askRoundTrip }
      }, vp.safe)

      check(audit.overlaps.length === 0, `HUD zero overlapping controls (${audit.overlaps.map((o) => `${o.a}×${o.b}`).join(', ') || 'clean'})`)
      check(audit.safeViolations.length === 0, `HUD zero safe-area/clip violations (${audit.safeViolations.map((s) => `${s.element}:${s.edges.join('+')}`).join(', ') || 'clean'})`)
      check(audit.askRoundTrip, 'ask-bar opens and closes cleanly')
      notes.push(`audited ${audit.count} visible HUD elements at ${vp.width}x${vp.height}`)
      await snap('hud', false)
    },
  },
  {
    index: 3,
    id: 'tools-weapons-maker',
    title: 'All 14 Tools/Weapons & AI Wish Placement',
    async run({ page, check, notes, snap }) {
      await page.evaluate(() => globalThis.engine.spells).catch(() => {})
      // Position facing a building wall so tools/placement hit real geometry
      await page.evaluate(() => {
        const e = globalThis.engine
        if (e.alive.riding) e.alive.mount(null)
        const g = e.ground(e.pose.x, e.pose.z)
        Object.assign(e.pose, { y: g + 3.2, yaw: 0, pitch: 0.04 })
      })
      await still(page, { limit: 30_000 }).catch(() => {})

      const toolAudit = await page.evaluate(async () => {
        const e = globalThis.engine
        const buttons = [...document.querySelectorAll('#tools button')]
        const names = buttons.map((b) => [...b.childNodes].filter((n) => n.nodeName !== 'I').map((n) => n.textContent ?? '').join('').trim())
        const picked = []
        for (let i = 0; i < names.length; i++) {
          e.pickTool(i)
          picked.push(e.tool)
          // Exercise non-explosive tools lightly (skip Charge/Big charge/Rocket/Cleave here to avoid filling frame with dust before scenario 4)
          if (!['Charge', 'Big charge', 'Rocket', 'Cleave'].includes(e.tool)) {
            e.input.use()
          }
          await new Promise((r) => setTimeout(r, 40))
        }
        // 14th tool: Wand (engine.wand) + voxel placement + maker readiness
        const hasWand = Boolean(e.wand)
        const placedBefore = e.fell?.asks ?? 0
        e.pickTool(6) // Brick
        await e.place().catch(() => {})
        const hit = await e.pick(0, 0).catch(() => null)
        if (hit) {
          const v = e.view()
          const c = [
            Math.floor(v.eye[0] + v.forward[0] * Math.max(20, hit.t - 4)),
            Math.floor(v.eye[1] + v.forward[1] * Math.max(20, hit.t - 4)),
            Math.floor(v.eye[2] + v.forward[2] * Math.max(20, hit.t - 4)),
          ]
          e.set(c, 4, 8 | (30 << 8))
        }
        const totalTools = names.length + (hasWand ? 1 : 0)
        const hasWishApi = typeof e.wish === 'function' || Boolean(e.asker) || Boolean(e.things)
        return {
          barCount: names.length,
          totalTools,
          names,
          pickedMatch: picked.every((n, i) => n === names[i]),
          hasWand,
          hasCombat: Boolean(e.combat),
          hasWishApi,
          editsRecorded: e.recorder?.edits?.length ?? 0,
          placedBefore,
          placedAfter: e.fell?.asks ?? 0,
        }
      })

      check(toolAudit.totalTools >= 13 && toolAudit.pickedMatch, `selected all ${toolAudit.totalTools} tools/weapons (bar=${toolAudit.barCount}, wand=${toolAudit.hasWand})`)
      check(toolAudit.hasCombat, 'combat weapon subsystem ready')
      check(toolAudit.hasWishApi, 'AI wish / maker placement API available')
      check(toolAudit.editsRecorded >= 1, `placement/edit recorded in flight recorder (${toolAudit.editsRecorded})`)
      notes.push(`tools: ${toolAudit.names.join(', ')}${toolAudit.hasWand ? ' + Wand' : ''}`)
      await still(page, { limit: 30_000 }).catch(() => {})
      await page.evaluate(() => { globalThis.engine?.billows?.clear?.() })
      await sleep(700)
      await snap('tools-weapons', true)
    },
  },
  {
    index: 4,
    id: 'destruction-cleave-timestop',
    title: 'Destruction, Cleave, Blasts & Time Stop',
    async run({ page, vp, check, notes, snap }) {
      const before = await page.evaluate(() => ({
        cells: globalThis.engine.fell?.cells ?? 0,
        pieces: globalThis.engine.fell?.pieces ?? 0,
        cuts: globalThis.engine.cleave?.stats?.cuts ?? 0,
        blasts: globalThis.engine.recorder?.summary?.().blasts ?? 0,
      }))

      // Aim at solid facade, fire Charge + Big charge + Cleave cut
      const dest = await page.evaluate(async () => {
        const e = globalThis.engine
        const gx = e.pose.x, gz = e.pose.z, gy = e.ground(gx, gz)
        // Find direction toward nearest building facade
        let bestYaw = e.pose.yaw
        for (let k = 0; k < 12; k++) {
          const yaw = (k * Math.PI * 2) / 12
          Object.assign(e.pose, { x: gx, y: gy + 3.5, z: gz, yaw, pitch: 0.05 })
          const hit = await e.pick(0, 0).catch(() => null)
          if (hit && hit.t > 40 && hit.t < 350 && [1, 2, 3, 4, 8, 9, 10, 11, 12].includes(hit.material)) {
            bestYaw = yaw
            break
          }
        }
        Object.assign(e.pose, { x: gx, y: gy + 3.5, z: gz, yaw: bestYaw, pitch: 0.05 })
        e.pickTool(1)
        await e.blast(14).catch(() => {})
        await new Promise((r) => setTimeout(r, 350))
        e.pickTool(2)
        await e.blast(26).catch(() => {})
        await new Promise((r) => setTimeout(r, 400))
        e.pickTool(5) // Cleave
        const cleft = e.cut ? await e.cut().catch(() => null) : null
        await new Promise((r) => setTimeout(r, 900))
        e.pickTool(1)
        return {
          cleft: Boolean(cleft),
          cuts: e.cleave?.stats?.cuts ?? 0,
          cells: e.fell?.cells ?? 0,
          pieces: e.fell?.pieces ?? 0,
          bodies: e.bodies ?? 0,
          blasts: e.recorder?.summary?.().blasts ?? 0,
        }
      })
      await still(page, { limit: 45_000 }).catch(() => {})
      await snap('blasts-cleave', true)

      check(dest.blasts > before.blasts || dest.cells > before.cells, `destruction removed voxels (cells ${before.cells}->${dest.cells}, blasts ${before.blasts}->${dest.blasts})`)
      check(dest.cuts > before.cuts || dest.cleft, `Cleave executed cut (cuts ${before.cuts}->${dest.cuts})`)

      // Time Stop (KeyT) toggle check
      const hasRewind = await page.evaluate(() => Boolean(globalThis.engine.rewind))
      if (hasRewind) {
        await page.keyboard.down('KeyT')
        await sleep(80)
        await page.keyboard.up('KeyT')
        const frozen = await page.waitForFunction(() => globalThis.engine.rewind?.state === 'frozen', null, { timeout: 6000 }).then(() => true, () => false)
        check(frozen, 'Time Stop (T) froze world simulation')
        await sleep(450)
        await snap('time-stop', false)
        if (vp.phone) {
          const pillInfo = await page.evaluate(() => {
            const pill = document.querySelector('#realm .time-stop-pill')
            return pill ? { tag: pill.tagName, text: (pill.textContent || '').trim(), hidden: pill.hidden } : null
          })
          check(
            Boolean(pillInfo && pillInfo.tag === 'BUTTON' && !pillInfo.hidden && /Tap to resume/i.test(pillInfo.text)),
            `mobile Time Stop banner offers tappable resume button (${pillInfo ? pillInfo.text : 'missing'})`,
          )
          await page.click('#realm .time-stop-pill')
        } else {
          await page.keyboard.down('KeyT')
          await sleep(80)
          await page.keyboard.up('KeyT')
        }
        const resumed = await page.waitForFunction(() => globalThis.engine.rewind?.state === 'live', null, { timeout: 6000 }).then(() => true, () => false)
        check(resumed, vp.phone ? 'Time Stop tap button resumed live simulation' : 'Time Stop (T) resumed live simulation')
      } else {
        notes.push('rewind/time-stop not active on this target')
      }
    },
  },
  {
    index: 5,
    id: 'vehicles-traffic-touch',
    title: 'Vehicles, Traffic & Touch Driving',
    async run({ page, vp, target, check, notes, snap }) {
      const mounted = await page.evaluate(async (target) => {
        const e = globalThis.engine
        e.billows?.clear?.()
        if (e.alive.riding) e.alive.mount(null)
        const ox = e.pose.x * 10, oz = e.pose.z * 10
        const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 }
        let cx = Math.round(ox), cz = Math.round(oz - 50)
        if (target !== 'city' && e.street) {
          const roads = e.street.roads(ox, oz, 2200)
          let bestDist = Infinity
          for (const r of roads) {
            if (r.open !== true || !r.line || r.line.length < 4) continue
            for (let i = 0; i + 3 < r.line.length; i += 2) {
              const x0 = r.line[i], z0 = r.line[i + 1]
              const x1 = r.line[i + 2], z1 = r.line[i + 3]
              const segLen = Math.hypot(x1 - x0, z1 - z0)
              if (segLen < 250) continue
              const dx = (x1 - x0) / segLen, dz = (z1 - z0) / segLen
              if (dx <= 0.85 || Math.abs(dz) >= 0.45) continue
              const tx = Math.round(x0 + dx * 30), tz = Math.round(z0 + dz * 30)
              const gy0 = Math.round(e.ground(tx / 10, tz / 10) * 10)
              if (gy0 <= -25) continue
              if (e.street.cars(tx, tz, 65).length) continue
              let clear = true
              for (const s of [0, 30, 80, 140, 200, 260]) {
                const gyS = Math.round(e.ground((tx + s) / 10, tz / 10) * 10)
                if (
                  Math.abs(gyS - gy0) > 35 ||
                  solid(tx + s, gyS + 8, tz) ||
                  solid(tx + s, gyS + 16, tz) ||
                  solid(tx + s, gyS + 10, tz - 12) ||
                  solid(tx + s, gyS + 10, tz + 12)
                ) {
                  clear = false
                  break
                }
              }
              const d = Math.hypot(tx - ox, tz - oz)
              if (clear && d < bestDist) {
                bestDist = d
                cx = tx; cz = tz
              }
            }
          }
        }
        const gy = Math.round(e.ground(cx / 10, cz / 10) * 10) + 5
        const car = await e.alive.spawn(e.fineCar([cx, gy, cz]))
        if (car.alive) e.alive.mount(car)
        return {
          ok: car.alive && e.alive.riding === car,
          id: car.id,
          name: car.name,
          controls: car.controls,
          spawnAt: [cx, gy, cz],
          streetCars: e.street ? e.street.cars(cx, cz, 1200).length : 0,
        }
      }, target)
      check(mounted.ok && VALID_VEHICLE_CONTROLS.includes(mounted.controls), `spawned & mounted vehicle (${mounted.name}, controls=${mounted.controls})`)

      // Settle wheels onto asphalt, accelerate East down open street with boost, then cruise briefly so boost jets clear before snap
      await sleep(200)
      await page.evaluate(() => {
        const e = globalThis.engine
        e.input.hold('KeyW', true)
        e.input.hold('ShiftLeft', true)
      })
      await sleep(650)
      await page.evaluate(() => {
        const e = globalThis.engine
        e.input.hold('ShiftLeft', false)
        e.input.hold('KeyH', true)
      })
      await sleep(450)
      const driveSnap = await page.evaluate(({ isPhone, isPortrait }) => {
        const e = globalThis.engine
        const tel = e.alive.telemetry
        const touchPanel = document.querySelector('[data-panel="living"]')
        const touchVisible = isPhone ? Boolean(touchPanel && getComputedStyle(touchPanel).display !== 'none') : true
        let whereCheck = { ok: true, detail: 'n/a' }
        if (isPhone && isPortrait) {
          const whereDiv = document.querySelector('#where > div')
          const util = document.querySelector('[data-panel="living"] .drive-util')
          const phoneTrig = document.querySelector('[data-panel="phone-trigger"]')
          const wb = whereDiv?.getBoundingClientRect()
          const ub = util?.getBoundingClientRect()
          const pb = phoneTrig && getComputedStyle(phoneTrig).display !== 'none' ? phoneTrig.getBoundingClientRect() : null
          const overflow = whereDiv ? getComputedStyle(whereDiv).textOverflow : ''
          const clippedMid = Boolean(wb && whereDiv && whereDiv.scrollWidth > wb.width + 1 && overflow !== 'ellipsis')
          const hitsUtil = Boolean(wb && ub && wb.right > ub.left - 4 && wb.top < ub.bottom && wb.bottom > ub.top)
          const hitsPhone = Boolean(wb && pb && pb.width > 0 && wb.left < pb.right + 2 && wb.right > pb.left - 2 && wb.top < pb.bottom + 2 && wb.bottom > pb.top - 2)
          whereCheck = {
            ok: Boolean(whereDiv && overflow === 'ellipsis' && !clippedMid && !hitsUtil && !hitsPhone),
            detail: `overflow=${overflow} right=${wb ? Math.round(wb.right) : '-'} utilLeft=${ub ? Math.round(ub.left) : '-'} hitsPhone=${hitsPhone}`,
          }
        }
        return {
          riding: Boolean(e.alive.riding),
          kmh: tel?.kmh ?? 0,
          gear: tel?.gear ?? 0,
          touchVisible,
          whereCheck,
        }
      }, { isPhone: vp.phone, isPortrait: vp.width < vp.height })
      await snap('driving', true)
      await page.evaluate(() => {
        const e = globalThis.engine
        for (const k of ['KeyW', 'KeyD', 'ShiftLeft', 'Space', 'KeyH']) e.input.hold(k, false)
        e.input.hold('KeyS', true)
      })
      const stopped = await page.waitForFunction(() => Math.abs(globalThis.engine.alive?.telemetry?.kmh ?? 0) < 2.0, null, { timeout: 2500 }).then(() => true, () => false)
      await page.evaluate(() => globalThis.engine.input.hold('KeyS', false))
      await sleep(2400)
      const settledTel = await page.evaluate(() => {
        const tel = globalThis.engine.alive?.telemetry
        return { kmh: Math.abs(tel?.kmh ?? 0), slip: Math.abs(tel?.slip ?? 0), drifting: Boolean(tel?.drifting) }
      })
      await snap('driving-settled', true)
      // No two storefront signs placed round the car share a slot on a wall (#255, page/sign-slots.ts).
      const signSlots = await page.evaluate(() => {
        const n = globalThis.engine.neighborhood
        if (!n) return null
        return typeof n.signConflicts === 'function' ? n.signConflicts() : ['neighborhood.signConflicts is missing']
      })
      if (signSlots) check(signSlots.length === 0, `placed storefront signs share no slot (${signSlots.length ? signSlots.slice(0, 3).join('; ') : 'clean'})`)
      await page.evaluate(() => {
        const e = globalThis.engine
        e.input.hold('KeyD', true)
        e.input.hold('Space', true)
      })
      await sleep(180)
      await page.evaluate(() => {
        const e = globalThis.engine
        e.input.hold('KeyD', false)
        e.input.hold('Space', false)
        if (e.alive.riding) e.alive.mount(null)
      })
      await sleep(250)

      check(driveSnap.riding && Number.isFinite(driveSnap.kmh), `driving telemetry live (${Math.round(driveSnap.kmh)} km/h, gear ${driveSnap.gear})`)
      check(stopped && settledTel.kmh < 2.5 && !settledTel.drifting, `stationary post-boost vehicle settled cleanly (kmh=${settledTel.kmh.toFixed(1)}, drifting=${settledTel.drifting})`)
      if (vp.phone) {
        check(driveSnap.touchVisible, 'touch driving controls visible while riding on phone')
        if (vp.width < vp.height) check(driveSnap.whereCheck.ok, `portrait driving #where uses clean ellipsis clear of utility rail (${driveSnap.whereCheck.detail})`)
      }
      notes.push(`street cars nearby: ${mounted.streetCars} (spawnAt=${mounted.spawnAt.join(',')})`)
    },
  },
  {
    index: 6,
    id: 'highways-viaducts-bridges',
    title: 'Highways, Viaducts & Bridges',
    async run({ page, vp, target, check, notes, snap }) {
      const bridgeRes = await page.evaluate(async ({ target, isPortrait }) => {
        const e = globalThis.engine
        if (e.alive.riding) e.alive.mount(null)
        if (e.me.on) e.me.walk(false)

        // On SF/world targets, fly directly onto the elevated US-101 Central Freeway viaduct framing downtown
        if (target !== 'city') {
          const spot = [52266, 36, 69292]
          const aim = isPortrait ? [53099, 92, 67338] : [53099, 105, 67338]
          const dx = aim[0] - spot[0], dy = aim[1] - spot[1], dz = aim[2] - spot[2]
          const yaw = Math.atan2(dx, -dz)
          const pitch = Math.max(-0.25, Math.min(0.1, Math.atan2(dy, Math.hypot(dx, dz))))
          Object.assign(e.pose, { x: spot[0], y: spot[1], z: spot[2], yaw, pitch })
          const until = performance.now() + 8000
          while (e.settling && performance.now() < until) await new Promise((r) => setTimeout(r, 100))
          const solid = (x, y, z) => { const k = e.kind(x * 10, y * 10, z * 10) & 15; return k !== 0 && k !== 5 }
          let raisedM = 0
          while ((solid(e.pose.x, e.pose.y, e.pose.z) || solid(e.pose.x, e.pose.y - 1, e.pose.z)) && raisedM < 120) {
            e.pose.y += 2
            raisedM += 2
          }
          const roads = e.street ? e.street.roads(e.pose.x * 10, e.pose.z * 10, 8000) : []
          return { mode: 'sf-viaduct', spot: [e.pose.x, e.pose.y, e.pose.z], raisedM, roadsNearby: roads.length }
        }

        // On city target (or fallback), construct an elevated viaduct deck + piers and stand on it
        const bx = Math.round(e.pose.x * 10)
        const bz = Math.round(e.pose.z * 10)
        const g = Math.round(e.ground(bx / 10, bz / 10) * 10)
        const deckY = g + 45 // 4.5 m elevated viaduct deck
        // Two piers + continuous deck span
        for (let dy = 0; dy <= 45; dy += 8) {
          e.set([bx - 50, g + dy, bz - 60], 6, 7)
          e.set([bx + 50, g + dy, bz - 60], 6, 7)
        }
        for (let dx = -54; dx <= 54; dx += 10) {
          e.set([bx + dx, deckY, bz - 60], 7, 7)
        }
        Object.assign(e.pose, { x: bx / 10, y: (deckY + 24) / 10, z: (bz - 60) / 10, yaw: Math.PI / 2, pitch: -0.22 })
        e.me.walk(true)
        return { mode: 'city-viaduct', deckY, groundY: g }
      }, { target, isPortrait: vp.width < vp.height })

      await arrive(page)
      await sleep(500)
      const onDeck = await page.evaluate(() => {
        const e = globalThis.engine
        const f = e.me.feet
        return { onFoot: e.me.on, feetY: f ? Math.round(f.at[1]) : null, poseY: Math.round(e.pose.y * 10) }
      })
      check(Number.isFinite(onDeck.poseY) && onDeck.poseY > -100, `elevated highway/viaduct stable (${bridgeRes.mode}, y=${onDeck.poseY})`)
      notes.push(`bridge check mode: ${bridgeRes.mode}`)
      await snap('viaduct-bridge', true)
      if (target !== 'city') {
        await blackHole(page, check, 'from the viaduct')
        // The picture is of the place as it is: nothing more is asked for once it is taken.
        const after = await page.evaluate(async () => {
          await new Promise((r) => setTimeout(r, 1200))
          const s = globalThis.engine.world.stats
          return { wanted: s.wanted, stale: s.stale }
        })
        check(after.wanted === 0 && after.stale === 0, `the viaduct's picture is of a settled world (${after.wanted} sectors asked for and ${after.stale} stale a second after it)`)
      }
      await page.evaluate(() => { if (globalThis.engine.me.on) globalThis.engine.me.walk(false) })
    },
  },
  {
    index: 7,
    id: 'doorsmash-interiors',
    title: 'DoorSmash & 3D Building Interiors',
    async run({ page, vp, check, notes, snap }) {
      const enterRes = await page.evaluate(async () => {
        const e = globalThis.engine
        if (!e.interiors || !e.delivery) return { available: false }
        if (e.alive.riding) e.alive.mount(null)
        if (!e.me.on && typeof e.me.walk === 'function') e.me.walk(true)
        e.delivery.startShift({ focus: 'citywide' })
        const offer = e.delivery.generateOffer({ pizza: true })
        const accepted = offer ? e.delivery.acceptOffer(offer.id) : false
        const store = offer?.store ?? {
          id: 'qa-pizzeria-1',
          name: 'QA Slice House',
          category: 'pizza',
          x: e.pose.x,
          z: e.pose.z,
          widthM: 12,
          heightM: 4,
          address: '100 Market St',
        }
        const entered = accepted && offer?.store ? e.delivery.enterStore(store) : false
        if (!entered) {
          e.interiors.enter({
            place: store,
            returnPose: { x: e.pose.x, y: e.pose.y, z: e.pose.z, yaw: e.pose.yaw },
          })
        }
        await new Promise((r) => setTimeout(r, 450))
        const bp = e.interiors.currentBlueprint
        return {
          available: true,
          onShift: e.delivery.onShift,
          accepted,
          active: e.interiors.active,
          storeName: e.interiors.currentPlace?.name ?? store.name,
          modules: bp?.modules?.length ?? 0,
          indoorMap: Boolean(e.interiors.indoorMapState()),
        }
      })

      check(enterRes.available, 'DoorSmash & 3D interior systems mounted on engine')
      if (enterRes.available) {
        check(enterRes.onShift && enterRes.active, `entered 3D interior "${enterRes.storeName}" (modules=${enterRes.modules}, indoorMap=${enterRes.indoorMap})`)
        // Walk a few steps inside the 3D interior
        await page.evaluate(() => globalThis.engine.input.hold('KeyW', true))
        await sleep(450)
        await page.evaluate(() => globalThis.engine.input.hold('KeyW', false))
        const signHudCheck = await page.evaluate(() => {
          const e = globalThis.engine
          const bp = e.interiors?.currentBlueprint
          const place = e.interiors?.currentPlace
          const v = e.view?.()
          if (!bp || !place || !v) return { ok: true, skipped: true }
          const vw = innerWidth || 1280
          const vh = innerHeight || 720
          const ox = Math.round(place.x * 10), oy = 4200, oz = Math.round(place.z * 10)
          const proj = (lx, ly, lz) => {
            const dx = (ox + lx * 10) - v.eye[0], dy = (oy + ly * 10) - v.eye[1], dz = (oz + lz * 10) - v.eye[2]
            const ahead = dx * v.forward[0] + dy * v.forward[1] + dz * v.forward[2]
            if (ahead <= 1) return null
            const rx = (dx * v.right[0] + dy * v.right[1] + dz * v.right[2]) / (ahead * v.tanHalf * v.aspect)
            const ry = (dx * v.up[0] + dy * v.up[1] + dz * v.up[2]) / (ahead * v.tanHalf)
            return [(rx * 0.5 + 0.5) * vw, (0.5 - ry * 0.5) * vh]
          }
          const projBox = (pts) => {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, hits = 0
            for (const p of pts) {
              const s = proj(p[0], p[1], p[2])
              if (!s) continue
              hits++
              if (s[0] < minX) minX = s[0]; if (s[0] > maxX) maxX = s[0]
              if (s[1] < minY) minY = s[1]; if (s[1] > maxY) maxY = s[1]
            }
            if (!hits || maxX < 0 || minX > vw || maxY < 0 || minY > vh) return null
            return { minX, minY, maxX, maxY }
          }
          const boxes = {}
          for (const s of bp.signs ?? []) {
            const cw = Math.cos(s.yaw ?? 0) * (s.widthM * 0.5), sw = Math.sin(s.yaw ?? 0) * (s.widthM * 0.5), hh = s.heightM * 0.5
            const b = projBox([
              [s.x - cw, s.y - hh, s.z - sw], [s.x + cw, s.y - hh, s.z + sw],
              [s.x - cw, s.y + hh, s.z - sw], [s.x + cw, s.y + hh, s.z + sw],
            ])
            if (b) boxes[s.id] = b
          }
          for (const m of bp.modules ?? []) {
            if (!m.id?.startsWith('lamp-')) continue
            const lh = m.kind === 'lantern_cluster' ? 0.68 : 0.62
            const b = projBox([
              [m.x - 0.32, m.y, m.z - 0.32], [m.x + 0.32, m.y, m.z - 0.32],
              [m.x - 0.32, m.y, m.z + 0.32], [m.x + 0.32, m.y, m.z + 0.32],
              [m.x - 0.32, m.y + lh, m.z - 0.32], [m.x + 0.32, m.y + lh, m.z - 0.32],
              [m.x - 0.32, m.y + lh, m.z + 0.32], [m.x + 0.32, m.y + lh, m.z + 0.32],
            ])
            if (b) boxes[m.id] = b
          }
          const overlaps = []
          const ids = Object.keys(boxes)
          for (let i = 0; i < ids.length; i++) {
            for (let j = i + 1; j < ids.length; j++) {
              const idA = ids[i], idB = ids[j]
              if (idA.startsWith('lamp-') && idB.startsWith('lamp-')) continue
              const a = boxes[idA], b = boxes[idB]
              const oxp = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX)
              const oyp = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY)
              if (oxp > 2 && oyp > 2) overlaps.push(`${idA} x ${idB} (${Math.round(oxp)}x${Math.round(oyp)}px)`)
            }
          }
          // Name tags over interior folk (#255): the "Driver" tag sat on the DOORSMASH PICKUP sign and ran off a portrait screen.
          const probe = document.body.appendChild(document.createElement('div'))
          probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
          const pad = getComputedStyle(probe), inset = (side) => parseFloat(pad.getPropertyValue(`padding-${side}`)) || 0
          const tags = []
          for (const p of e.interiors.folk?.(v, 1) ?? []) {
            if (!p.name) continue
            const s = proj((p.at[0] - ox) / 10, (p.at[1] - oy) / 10 + 2.1, (p.at[2] - oz) / 10)
            if (!s) continue
            const w = 9 * p.name.length + 16, t = { minX: s[0] - w / 2, maxX: s[0] + w / 2, minY: s[1] - 14, maxY: s[1] + 14 }
            const off = t.minX < inset('left') || t.maxX > vw - inset('right') || t.minY < inset('top') || t.maxY > vh - inset('bottom')
            const over = Object.entries(boxes).filter(([id, b]) => !id.startsWith('lamp-') && Math.min(b.maxX, t.maxX) - Math.max(b.minX, t.minX) > 2 && Math.min(b.maxY, t.maxY) - Math.max(b.minY, t.minY) > 2).map(([id]) => id)
            if (off || over.length) tags.push(`${p.name}${off ? ' off-screen' : ''}${over.length ? ` over ${over.join(',')}` : ''}`)
          }
          probe.remove()
          return { ok: overlaps.length === 0, overlaps, tags }
        })
        check(signHudCheck.ok, `interior signs & ceiling lamps clear (${signHudCheck.overlaps?.join('; ') || '0 overlaps'})`)
        if (signHudCheck.tags) check(signHudCheck.tags.length === 0, `interior name tags clear of signs and inside the screen (${signHudCheck.tags.join('; ') || 'clean'})`)
        const interiorHud = await page.evaluate((isPhone) => {
          const e = globalThis.engine
          const sel = '#notices p, [data-panel="phone-toast"].show, [data-panel="store-checklist"], #minimap, [data-panel="phone-trigger"], #where, #ask-row'
          const items = [...document.querySelectorAll(sel)].filter((el) => {
            const s = getComputedStyle(el)
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false
            const b = el.getBoundingClientRect()
            return b.width >= 1 && b.height >= 1
          }).map((el) => {
            const b = el.getBoundingClientRect()
            const panel = el.closest('[data-panel]')
            const name = el.id ? `#${el.id}` : panel ? `[data-panel="${panel.dataset.panel}"]` : el.tagName
            return { name, left: b.left, top: b.top, right: b.right, bottom: b.bottom }
          })
          const overlaps = []
          for (let i = 0; i < items.length; i++) {
            for (let j = i + 1; j < items.length; j++) {
              const a = items[i], b = items[j]
              const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left)
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
              if (ox >= 4 && oy >= 4 && ox * oy > 16) overlaps.push({ a: a.name, b: b.name, overlapPx: Math.round(ox * oy) })
            }
          }
          const touchCopyViolations = []
          if (isPhone) {
            for (const el of document.querySelectorAll('#notices p, [data-panel="store-checklist"], [data-panel="store-markers"] .sm-pin.near')) {
              const s = getComputedStyle(el)
              if (s.display === 'none' || s.visibility === 'hidden') continue
              const txt = (el.textContent || '').trim()
              if (/\bWASD\b|\bPress E\b|\bE to interact\b/i.test(txt)) touchCopyViolations.push(txt)
            }
          }
          const v = e.view?.()
          const staffBubbles = v && e.interiors?.folk ? e.interiors.folk(v, 1).filter((p) => Boolean(p.says)).length : 0
          const whereEl = document.querySelector('#where')
          const whereHidden = !whereEl || getComputedStyle(whereEl).display === 'none' || getComputedStyle(whereEl).visibility === 'hidden'
          return { count: items.length, overlaps, touchCopyViolations, staffBubbles, whereHidden }
        }, vp.phone)
        check(interiorHud.whereHidden, 'street address #where hidden inside 3D interior')
        check(interiorHud.overlaps.length === 0, `interior HUD zero overlapping toasts/minimap/checklist (${interiorHud.overlaps.map((o) => `${o.a}×${o.b}`).join(', ') || 'clean'})`)
        check(interiorHud.touchCopyViolations.length === 0, `touch interior UI shows zero keyboard-only hints (${interiorHud.touchCopyViolations.join(' | ') || 'clean'})`)
        check(interiorHud.staffBubbles === 0, `interior worker speech bubbles clear of back-wall sign (${interiorHud.staffBubbles})`)
        await snap('interior-3d', true)

        const exited = await page.evaluate(() => {
          const e = globalThis.engine
          e.interiors.exit()
          for (const ord of [...(e.delivery.activeOrders ?? [])]) e.delivery.cancelOrder(ord.id)
          e.delivery.endShift()
          return {
            active: e.interiors.active,
            onShift: e.delivery.onShift,
            routeStops: e.delivery.routeStops?.length ?? 0,
          }
        })
        await sleep(250)
        check(!exited.active && !exited.onShift && exited.routeStops === 0, `exited 3D interior and ended DoorSmash shift cleanly (routeStops=${exited.routeStops})`)
        notes.push(`store="${enterRes.storeName}" modules=${enterRes.modules}`)
      }
    },
  },
  {
    index: 8,
    id: 'living-city-pedestrians',
    title: 'Living City & Pedestrians',
    async run({ page, target, check, notes, snap }) {
      if (target !== 'city') {
        const [speckle] = await pyramidSpeckle(page)
        check(speckle <= PYRAMID_SPECKLE_MOST, `the Pyramid's face is one tone from 430 m, not striped (speckle ${speckle} of its pixels; at most ${PYRAMID_SPECKLE_MOST})`)
        await snap('pyramid', false)
      }
      const before = await page.evaluate((target) => {
        const e = globalThis.engine
        if (e.alive.riding) e.alive.mount(null)
        if (e.me.on) e.me.walk(false)
        const anoms = e.recorder?.anomalies ?? []
        const pedGlitches = anoms.filter((a) => a.kind === 'pedestrian_glitch').length
        const insideSolid = anoms.filter((a) => a.kind === 'inside_solid').length
        if (target !== 'city') {
          // Fly down the open Columbus Ave centerline clear of foreground trees/wires so fine tiles settle before walking
          Object.assign(e.pose, { x: 52308, y: 24, z: 66502, yaw: 2.20, pitch: -0.04 })
        }
        return { pedGlitches, insideSolid }
      }, target)
      await arrive(page)
      if (target !== 'city') {
        // The trolley wires over Columbus Ave stay overhead (#255: they read as ropes run down into the street): every
        // cell of a wire (dark steel, `street_furniture.py` DARK, with air round it) in a corridor 24 m wide down the
        // avenue from 10 m behind the eye to 300 m ahead of it stands at least 4.5 m over the ground. It says how far
        // ahead they go.
        // (A few million cells asked at once held the page for two seconds, a stall the recorder rightly reported: it
        // asks a slice of the corridor at a time and lets the page draw between them.)
        const wires = await page.evaluate(async () => {
          const e = globalThis.engine
          const cx = e.pose.x * 10, cz = e.pose.z * 10, fx = Math.sin(e.pose.yaw), fz = -Math.cos(e.pose.yaw)
          let cells = 0, lowest = Infinity, at = null, farthest = 0
          const seen = new Set()
          for (let ahead = -100; ahead <= 3000; ahead += 3) {
            if ((ahead + 100) % 60 === 0) await new Promise((r) => setTimeout(r, 0))
            for (let side = -120; side <= 120; side += 3) {
              const x = Math.round(cx + fx * ahead - fz * side), z = Math.round(cz + fz * ahead + fx * side), key = x * 1e6 + z
              if (seen.has(key)) continue
              seen.add(key)
              const g = Math.round(e.ground(x / 10, z / 10) * 10)
              if (!Number.isFinite(g)) continue
              for (let y = g + 2; y <= g + 90; y++) {
                const k = e.kind(x, y, z)
                if ((k & 15) !== 12 || (k >> 8 & 255) !== 14) continue
                // (A wire is a line a cell or two thick with air over and under it: a storefront's dark steel edge under
                // its overhang is the same colour, 1.8 m up, and is a sheet, not a wire. A line crosses a 5 by 5 patch
                // in at most 9 cells.)
                if (e.kind(x, y + 3, z) || e.kind(x, y - 3, z)) continue
                let sheet = 0
                for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (e.kind(x + dx, y, z + dz) === k) sheet++
                if (sheet > 10) continue
                // (And over the street, with nothing but wire for 2 m over it: what is under a building's front is the
                // building's.)
                let roofed = false
                for (let up = 4; up <= 20 && !roofed; up++) { const o = e.kind(x, y + up, z); roofed = o !== 0 && o !== k }
                if (roofed) continue
                cells++
                farthest = Math.max(farthest, ahead)
                if (y - g < lowest) { lowest = y - g; at = [x, y, z] }
              }
            }
          }
          return { cells, lowest, at, farthest }
        })
        // A warning, not a gate: storefront frames and posts under awnings are the same dark steel with sky over them,
        // and this cannot tell them from a wire (core/src/bay.rs `aerial_cables_stay_overhead` gates the wires' height).
        check(wires.cells > 0 && wires.lowest >= 45, `the trolley wires stay overhead: ${wires.cells} dark steel cells that look like wire down 300 m of the avenue, the lowest ${(wires.lowest / 10).toFixed(1)} m over the ground${wires.at ? ` at ${wires.at.join(',')}` : ''} (at least 4.5); they reach ${(wires.farthest / 10).toFixed(0)} m ahead`, true)
        notes.push(`wires: ${wires.cells} cells, lowest ${wires.lowest} cells over the ground at ${wires.at?.join(',') ?? '-'}, farthest ${wires.farthest} cells ahead`)
      }
      await page.evaluate(() => {
        const e = globalThis.engine
        const baseX = e.pose.x, baseZ = e.pose.z
        const fx = Math.sin(e.pose.yaw), fz = -Math.cos(e.pose.yaw)
        const isClear = (tx, tz) => {
          const g = e.ground(tx, tz)
          if (!Number.isFinite(g) || g <= -2.5) return null
          let fy = typeof e.feet === 'function' ? e.feet(Math.round(tx * 10), Math.round(tz * 10)) : Math.round(g * 10) + 1
          if (fy - g * 10 > 25 || (g * 10 > -25 && fy < g * 10 - 4)) fy = Math.round(g * 10) + 1
          const cx = tx * 10, cz = tz * 10
          if ((e.kind(cx, fy + 5, cz) & 15) !== 0 || (e.kind(cx, fy + 10, cz) & 15) !== 0 || (e.kind(cx, fy + 15, cz) & 15) !== 0) return null
          for (const d of [2, 4, 6]) {
            if ((e.kind((tx + fx * d) * 10, fy + 15, (tz + fz * d) * 10) & 15) !== 0) return null
          }
          const nearCars = e.street ? e.street.cars(cx, cz, 85) : []
          for (const c of nearCars) {
            const dx = c.x - cx, dz = c.z - cz
            const ahead = dx * fx + dz * fz
            const side = Math.abs(dx * -fz + dz * fx)
            if (Math.hypot(dx, dz) < 42 || (ahead > -10 && ahead < 68 && side < 32)) return null
          }
          return fy
        }
        const rx = -fz, rz = fx
        let chosen = null
        const candidates = [[rx * 4.5, rz * 4.5], [rx * -4.5, rz * -4.5], [rx * 6, rz * 6], [rx * -6, rz * -6], [0, 0]]
        for (const r of [2, 4, 6, 8]) {
          for (let i = 0; i < 8; i++) {
            const a = (i * Math.PI) / 4
            candidates.push([Math.cos(a) * r, Math.sin(a) * r])
          }
        }
        for (const [dx, dz] of candidates) {
          const fy = isClear(baseX + dx, baseZ + dz)
          if (fy !== null) {
            chosen = { x: baseX + dx, y: fy / 10 + 1.7, z: baseZ + dz }
            break
          }
        }
        if (chosen) {
          Object.assign(e.pose, { x: chosen.x, y: chosen.y, z: chosen.z, pitch: -0.05 })
        } else {
          const g = e.ground(baseX, baseZ)
          Object.assign(e.pose, { y: g + 1.8, pitch: -0.05 })
        }
        e.me.walk(true)
      })
      await sleep(350)
      // Walk briefly on foot and let the 1 Hz passive pedestrian detector run across >= 2 ticks
      await page.evaluate(() => globalThis.engine.input.hold('KeyW', true))
      await sleep(1200)
      await page.evaluate(() => globalThis.engine.input.hold('KeyW', false))
      await sleep(1100)

      const pedInfo = await page.evaluate((prev) => {
        const e = globalThis.engine
        const crowd = e.street?.crowdAiStats?.() ?? null
        const anoms = e.recorder?.anomalies ?? []
        const glitches = anoms.filter((a) => a.kind === 'pedestrian_glitch').length
        const insideSolid = anoms.filter((a) => a.kind === 'inside_solid').length
        return {
          folkDrawn: e.folk?.drawn?.people ?? 0,
          folkSources: e.folk?.from?.length ?? 0,
          crowd,
          glitchesDuring: Math.max(0, glitches - prev.pedGlitches),
          insideSolidDuring: Math.max(0, insideSolid - prev.insideSolid),
        }
      }, before)
      check(pedInfo.folkSources >= 1, `living city folk providers active (${pedInfo.folkSources} providers, ${pedInfo.folkDrawn} drawn)`)
      check(pedInfo.glitchesDuring === 0, `zero pedestrian_glitch anomalies (${pedInfo.glitchesDuring})`)
      check(pedInfo.insideSolidDuring === 0, `zero inside_solid anomalies while walking on foot (${pedInfo.insideSolidDuring})`)
      // Step clear if a traffic car drove within 4.5 m in front of the camera right before snapshot
      await page.evaluate(() => {
        const e = globalThis.engine
        if (!e.street) return
        const fx = Math.sin(e.pose.yaw), fz = -Math.cos(e.pose.yaw)
        const rx = -fz, rz = fx
        const nearBlocker = () => {
          const cx = e.pose.x * 10, cz = e.pose.z * 10
          return e.street.cars(cx, cz, 75).some((c) => {
            const dx = c.x - cx, dz = c.z - cz
            const ahead = dx * fx + dz * fz, side = Math.abs(dx * rx + dz * rz)
            return Math.hypot(dx, dz) < 42 || (ahead > -10 && ahead < 52 && side < 32)
          })
        }
        if (nearBlocker()) {
          for (const off of [2.5, -2.5, 4.5, -4.5]) {
            const tx = e.pose.x + rx * off, tz = e.pose.z + rz * off
            const g = e.ground(tx, tz)
            const fy = Math.round(g * 10) + 1
            if (g > -2.5 && (e.kind(tx * 10, fy + 10, tz * 10) & 15) === 0 && (e.kind(tx * 10, fy + 16, tz * 10) & 15) === 0) {
              e.pose.x = tx; e.pose.z = tz; e.pose.y = g + 1.8
              if (!nearBlocker()) break
            }
          }
        }
      })
      notes.push(`folk drawn=${pedInfo.folkDrawn}${pedInfo.crowd ? ` rvoAgents=${pedInfo.crowd.rvoAgents}` : ''}`)
      const pedShot = await snap('pedestrians', true)
      check((pedShot?.mean ?? 0) >= 0.08, `pedestrian frame is open-air, not embedded in dark solid voxels (mean=${pedShot?.mean ?? '-'})`)
      await page.evaluate(() => { if (globalThis.engine.me.on) globalThis.engine.me.walk(false) })
    },
  },
  {
    index: 9,
    id: 'water-buoyancy',
    title: 'Water & Buoyancy',
    async run({ page, target, check, notes, snap }) {
      const waterInfo = await page.evaluate(async (target) => {
        const e = globalThis.engine
        if (e.interiors?.active) e.interiors.exit()
        if (e.me.on) e.me.walk(false)
        const hasWater = Boolean(e.water)
        if (target !== 'city') {
          // Teleport to the SF Bay Embarcadero waterfront just east of the Ferry Building looking over real Bay water + Bay Bridge
          const spot = [53540, 14, 66640]
          const aim = [54200, 1, 66400]
          const dx = aim[0] - spot[0], dy = aim[1] - spot[1], dz = aim[2] - spot[2]
          Object.assign(e.pose, { x: spot[0], y: spot[1], z: spot[2], yaw: Math.atan2(dx, -dz), pitch: -0.22 })
          const until = performance.now() + 8000
          while (e.settling && performance.now() < until) await new Promise((r) => setTimeout(r, 100))
          const solid = (x, y, z) => { const k = e.kind(x * 10, y * 10, z * 10) & 15; return k !== 0 && k !== 5 }
          let raisedM = 0
          while ((solid(e.pose.x, e.pose.y, e.pose.z) || solid(e.pose.x, e.pose.y - 1, e.pose.z)) && raisedM < 120) {
            e.pose.y += 2
            raisedM += 2
          }
          const v = e.view()
          const flen = Math.hypot(v.forward[0], v.forward[2]) || 1
          const fx = v.forward[0] / flen, fz = v.forward[2] / flen
          const rx = -fz, rz = fx
          const isOpenWater = (cx, cz) => {
            const tg = Math.round(e.ground(cx / 10, cz / 10) * 10)
            if (tg > 1) return null
            for (const [ox, oz] of [[0, 0], [15, 0], [-15, 0], [0, 15], [0, -15]]) {
              const x = cx + ox, z = cz + oz
              const g = Math.round(e.ground(x / 10, z / 10) * 10)
              if (g > 1) return null
              for (const y of [2, 8, 14]) {
                const k = e.kind(x, y, z) & 15
                if (k !== 0 && k !== 5) return null
              }
            }
            return Math.max(tg, 0)
          }
          let bx = Math.round(e.pose.x * 10 + fx * 220)
          let bz = Math.round(e.pose.z * 10 + fz * 220)
          let gy = Math.round(e.ground(bx / 10, bz / 10) * 10)
          let foundWater = false, usedLat = 0
          outer: for (const d of [160, 200, 240, 280, 340, 400, 460]) {
            for (const lat of [-120, -180, -240, -60, 0, 60, 120, 180]) {
              const tx = Math.round(e.pose.x * 10 + fx * d + rx * lat)
              const tz = Math.round(e.pose.z * 10 + fz * d + rz * lat)
              const tg = isOpenWater(tx, tz)
              if (tg !== null) {
                bx = tx; bz = tz; gy = tg; foundWater = true; usedLat = lat
                break outer
              }
            }
          }
          if (usedLat !== 0) {
            const wYaw = Math.atan2(bx / 10 - e.pose.x, -(bz / 10 - e.pose.z))
            let dYaw = wYaw - e.pose.yaw
            dYaw -= Math.round(dYaw / (Math.PI * 2)) * (Math.PI * 2)
            e.pose.yaw += dYaw * 0.55
          }
          // Drop a channel buoy over open Bay water (#255: a plain wooden crate read as a stray yellow cube): a red
          // can 1.4 m across with a white band, a red lattice tower on it, a red topmark and a lamp, 2.4 m in all.
          // All of it is wood, and its can is a sealed shell two cells thick, as the crate was: a solid can sank.
          let crateId = 0
          if (e.alive?.spawn) {
            const sx = 14, sy = 24, sz = 14
            const red = 10 | (20 << 8), white = 10 | (1 << 8), lamp = 10 | (60 << 8)
            const cells = new Int32Array(sx * sy * sz)
            const put = (x, y, z, k) => { cells[x + sx * (z + sz * y)] = k }
            for (let y = 0; y < sy; y++) {
              for (let z = 0; z < sz; z++) {
                for (let x = 0; x < sx; x++) {
                  const r = Math.hypot(x + 0.5 - sx / 2, z + 0.5 - sz / 2)
                  if (y <= 8 && r <= 7 && (r > 5 || y < 2 || y > 6)) put(x, y, z, y === 5 || y === 6 ? white : red)
                  else if (y === 9 && r <= 5) put(x, y, z, white)
                  else if (y >= 10 && y <= 18 && Math.abs(Math.abs(x + 0.5 - sx / 2) - 2.5) < 0.6 && Math.abs(Math.abs(z + 0.5 - sz / 2) - 2.5) < 0.6) put(x, y, z, red)
                  else if (y === 18 && r <= 3.6) put(x, y, z, red)
                  else if (y >= 19 && y <= 21 && r <= 2.2) put(x, y, z, red)
                  else if (y >= 22 && r <= 1.2) put(x, y, z, lamp)
                }
              }
            }
            const crate = await e.alive.spawn({
              name: 'Channel Buoy',
              cells,
              size: [sx, sy, sz],
              low: [bx - Math.floor(sx / 2), Math.max(gy + 10, 14), bz - Math.floor(sz / 2)],
              controls: 'ride',
              take: false,
              motor: { front: 0, grip: 0.4, power: 0, top: 0, steer: 0, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 2000, feet: [] },
            }).catch(() => null)
            crateId = crate?.id ?? 0
          }
          if (!crateId) {
            e.set([bx, Math.max(gy + 12, 18), bz], 5, 10)
          }
          await new Promise((r) => setTimeout(r, 900))
          const sampleMat = e.kind(bx, gy, bz) & 15
          return { mode: 'sf-bay', hasWater, flowing: Boolean(e.flowing), sampleMat, foundWater, crateId, crateAt: [bx, gy, bz] }
        }
        // On /city target, carve a basin ahead and fill with real water (material 5, not 13=leaves) + buoyant wood crate (10)
        const v = e.view()
        const fx = v.forward[0], fz = v.forward[2]
        const flen = Math.hypot(fx, fz) || 1
        const dx = fx / flen, dz = fz / flen
        const bx = Math.round(e.pose.x * 10 + dx * 65), bz = Math.round(e.pose.z * 10 + dz * 65)
        const gy = Math.round(e.ground(bx / 10, bz / 10) * 10)
        e.set([bx, gy - 4, bz], 14, 0)
        e.set([bx, gy - 6, bz], 12, 5)
        // Drop a buoyant wood block (material 10) over the water pool
        e.set([bx, gy + 10, bz], 4, 10)
        Object.assign(e.pose, { y: (gy + 32) / 10, pitch: -0.32 })
        await new Promise((r) => setTimeout(r, 700))
        const sampleMat = e.kind(bx, gy - 6, bz) & 15
        return { mode: 'city-pool', hasWater, flowing: Boolean(e.flowing), sampleMat, foundWater: sampleMat === 5, crateAt: [bx, gy - 6, bz] }
      }, target)
      await still(page, { limit: 35_000 }).catch(() => {})
      if (waterInfo.mode === 'sf-bay') check(waterInfo.crateId > 0, `a channel buoy is made in the bay (body ${waterInfo.crateId}; that it floats is seen in the picture)`)
      check(waterInfo.hasWater && waterInfo.foundWater, `water renderer active (${waterInfo.mode}, foundWater=${waterInfo.foundWater}, sampleMat=${waterInfo.sampleMat}, flowing=${waterInfo.flowing})`)
      notes.push(`water mode=${waterInfo.mode} sampleMat=${waterInfo.sampleMat} flowing=${waterInfo.flowing} foundWater=${waterInfo.foundWater} crateId=${waterInfo.crateId ?? '-'} crateAt=${waterInfo.crateAt ? waterInfo.crateAt.join(',') : '-'}`)
      await snap('water-buoyancy', true)
    },
  },
  {
    index: 10,
    id: 'night-rain-gi-reset-soak',
    title: 'Night / Rain / GI Lighting + Reset & Memory Soak',
    async run({ page, vp, target, soakS, check, notes, snap }) {
      if (target !== 'city') {
        await page.evaluate(async () => {
          const e = globalThis.engine
          if (document.documentElement.classList.contains('first') && typeof e.first?.engage === 'function') {
            e.first.engage()
            await new Promise((r) => setTimeout(r, 350))
          }
          if (e.alive.riding) e.alive.mount(null)
          Object.assign(e.pose, { x: 52308, y: 24, z: 66502, yaw: 2.20, pitch: -0.04 })
        })
        await arrive(page, 30_000)
        await page.evaluate(() => {
          const e = globalThis.engine
          const g = e.ground(e.pose.x, e.pose.z)
          e.pose.y = g + 1.8
          if (!e.me.on && typeof e.me.walk === 'function') e.me.walk(true)
        })
      }
      // Enable Night + Rain + GI and frame illuminated street & rain (plus landscape vehicle cue check for H2)
      const nightStats = await page.evaluate(async (needLandscapeCue) => {
        const e = globalThis.engine
        e.pose.pitch = -0.04
        e.hour = 21.5
        e.rain = 0.85
        if (e.gi) e.gi.enabled = true
        await new Promise((r) => setTimeout(r, 700))
        let spawnedCueCarId = null
        const hasCue = [...document.querySelectorAll('#cues p')].some((el) => {
          if (el.hidden) return false
          const s = getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) <= 0.1) return false
          const b = el.getBoundingClientRect()
          return b.width > 10 && b.height > 10 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight
        })
        if (needLandscapeCue && !hasCue) {
          const v = typeof e.view === 'function' ? e.view() : null
          const f = e.me?.feet?.at
          const fx = v?.forward?.[0] ?? Math.sin(e.pose.yaw), fz = v?.forward?.[2] ?? -Math.cos(e.pose.yaw)
          const rx = v?.right?.[0] ?? Math.cos(e.pose.yaw), rz = v?.right?.[2] ?? Math.sin(e.pose.yaw)
          const bx = f?.[0] ?? e.pose.x * 10, bz = f?.[2] ?? e.pose.z * 10
          const offsets = [[24, 0], [26, 8], [28, -8], [28, 18], [32, -18], [22, 24], [36, 14]]
          for (const [af, ar] of offsets) {
            const cx = Math.round(bx + fx * af + rx * ar)
            const cz = Math.round(bz + fz * af + rz * ar)
            const gy = Math.round(e.ground(cx / 10, cz / 10) * 10)
            const cy = gy + 5
            const surf = e.kind(cx, gy, cz) & 15
            const under = e.kind(cx, gy - 1, cz) & 15
            if (surf !== 6 && under !== 6) continue
            if ((e.kind(cx, cy + 5, cz) & 15) !== 0 || (e.kind(cx, cy + 12, cz) & 15) !== 0) continue
            if (e.street && e.street.cars(cx, cz, 95).length > 0) continue
            const car = await e.alive.spawn(e.fineCar([cx, cy, cz]))
            globalThis.__qaCueCar = car
            spawnedCueCarId = car?.id ?? null
            break
          }
          if (spawnedCueCarId === null) {
            const cx = Math.round(bx + fx * 28 + rx * 18)
            const cz = Math.round(bz + fz * 28 + rz * 18)
            const cy = Math.round(e.ground(cx / 10, cz / 10) * 10) + 5
            const car = await e.alive.spawn(e.fineCar([cx, cy, cz]))
            globalThis.__qaCueCar = car
            spawnedCueCarId = car?.id ?? null
          }
        }
        return {
          hour: e.hour,
          rain: e.rain,
          giEnabled: Boolean(e.gi?.enabled),
          giActive: Boolean(e.gi?.active),
          localLights: e.localLights?.count ?? e.clusterLights?.count ?? 0,
          spawnedCueCarId,
        }
      }, vp.phone && vp.width > vp.height)
      check(Math.abs((nightStats.hour ?? 0) - 21.5) < 0.2 && nightStats.rain >= 0.8, `night (${nightStats.hour}h) + rain (${nightStats.rain}) applied (GI enabled=${nightStats.giEnabled}, active=${nightStats.giActive})`)
      if (vp.phone && vp.width > vp.height) {
        await page.waitForFunction(() => [...document.querySelectorAll('#cues p')].some((el) => {
          if (el.hidden) return false
          const s = getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) <= 0.1) return false
          const b = el.getBoundingClientRect()
          return b.width > 10 && b.height > 10 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight
        }), null, { timeout: 3500 }).catch(() => false)
      }
      const nightShot = await snap('night-rain-gi', true)
      check((nightShot?.mean ?? 0) >= 0.085, `night street lighting stays legible (mean=${nightShot?.mean ?? '-'})`)
      if (target !== 'city') {
        // The body hides the street behind it (#255: rain's streaks over the coat read as a body seen through). Its
        // coat is brown and the wet street by night is grey to blue: the middle of its back is far redder than blue.
        const back = await page.evaluate(() => {
          const e = globalThis.engine, b = e.me?.on ? e.playHud?.body?.() : null
          if (!b) return null
          const t = e.view().tanHalf, at = (x, y) => [((x / innerWidth) - 0.5) * 2 * t * (innerWidth / innerHeight), (0.5 - y / innerHeight) * 2 * t]
          const w = b.right - b.left, h = b.bottom - b.top
          const lo = at(b.left + w * 0.35, b.top + h * 0.5), hi = at(b.left + w * 0.65, b.top + h * 0.28)
          return { right: [lo[0], hi[0]], up: [lo[1], hi[1]] }
        })
        if (back) {
          const coat = await worldPixels(page, { pxPerTan: 650, box: back })
          const warm = coat.mean[0] / Math.max(coat.mean[2], 1)
          check(coat.w > 0 && warm >= 1.25, `the body is opaque by night in rain: its coat's back is its own brown (red over blue ${warm.toFixed(2)}, mean ${coat.mean.join('/')}; a street seen through it is under 1.1)`)
        } else {
          notes.push('no body on foot at the night picture: its opacity was not measured')
        }
      }
      if (vp.phone) {
        const cueOverlaps = await page.evaluate((requireCue) => {
          const cues = [...document.querySelectorAll('#cues p')].filter((el) => {
            if (el.hidden) return false
            const s = getComputedStyle(el)
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) <= 0) return false
            const b = el.getBoundingClientRect()
            return b.width > 10 && b.height > 10 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight
          })
          const btns = [...document.querySelectorAll('#realm .act :is(.use, .up, .down, .walks, .toolkey), #aim')].filter((el) => {
            if (el.hidden) return false
            const s = getComputedStyle(el)
            return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0
          })
          const hits = []
          for (const c of cues) {
            const cb = c.getBoundingClientRect()
            if (cb.width < 1 || cb.height < 1) continue
            for (const b of btns) {
              const bb = b.getBoundingClientRect()
              if (bb.width < 1 || bb.height < 1) continue
              const ox = Math.min(cb.right, bb.right) - Math.max(cb.left, bb.left)
              const oy = Math.min(cb.bottom, bb.bottom) - Math.max(cb.top, bb.top)
              if (ox >= 2 && oy >= 2 && ox * oy > 4) hits.push({ cue: (c.textContent || '').trim(), btn: b.id || b.className, area: Math.round(ox * oy) })
            }
          }
          return { count: cues.length, hits, missing: requireCue && cues.length === 0 }
        }, vp.width > vp.height)
        check(!cueOverlaps.missing && cueOverlaps.hits.length === 0, `world cues zero overlap with mobile action buttons & reticle (cues=${cueOverlaps.count}, ${cueOverlaps.hits.map((o) => `${o.cue}×${o.btn}`).join(', ') || 'clean'})`)
      }
      if (nightStats.spawnedCueCarId !== null) {
        await page.evaluate(() => {
          const e = globalThis.engine
          const c = globalThis.__qaCueCar
          if (c && c.alive) e.alive?.vanish?.(c)
          globalThis.__qaCueCar = null
        }).catch(() => {})
      }

      // Reset cycles + timed soak (sampling JS heap & FPS)
      const memBefore = await page.evaluate(() => performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null)
      const memAnomsBefore = await page.evaluate(() => globalThis.engine.recorder?.anomalies?.filter((a) => a.kind === 'memory_pressure').length ?? 0)
      const resetCycles = soakS > 0 ? 2 : 0
      for (let r = 0; r < resetCycles; r++) {
        await page.evaluate(async () => { if (typeof globalThis.engine.reset === 'function') await globalThis.engine.reset() })
        await still(page, { limit: 45_000 }).catch(() => {})
        await sleep(300)
      }
      // Restore crisp daytime clear sky for post-reset soak verification
      await page.evaluate(() => {
        const e = globalThis.engine
        e.hour = 14
        e.rain = 0
      })

      const soakMs = soakS > 0 ? Math.max(1000, Math.round(soakS * 1000)) : 250
      const soakStart = Date.now()
      const heapTrace = []
      while (Date.now() - soakStart < soakMs) {
        const s = await page.evaluate(() => ({
          usedMb: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null,
          fpsP50: globalThis.engine.recorder?.summary?.().fpsP50 ?? null,
        }))
        heapTrace.push(s)
        await sleep(Math.min(1000, Math.max(200, soakMs - (Date.now() - soakStart))))
      }

      const memAfter = heapTrace.at(-1)?.usedMb ?? null
      const memDelta = memBefore !== null && memAfter !== null ? Math.round((memAfter - memBefore) * 10) / 10 : null
      const memAnomsAfter = await page.evaluate(() => globalThis.engine.recorder?.anomalies?.filter((a) => a.kind === 'memory_pressure').length ?? 0)
      const memAnomsDuring = Math.max(0, memAnomsAfter - memAnomsBefore)
      check(memAnomsDuring === 0, `zero memory_pressure anomalies across ${resetCycles} resets + ${soakS}s soak (heap ${memBefore ?? '-'} -> ${memAfter ?? '-'} MB, delta=${memDelta ?? '-'} MB)`)
      const postHud = await page.evaluate(() => {
        const e = globalThis.engine
        const promptEl = document.querySelector('[data-panel="social"] .vw-social-prompt')
        const promptHidden = !promptEl || promptEl.hidden || getComputedStyle(promptEl).display === 'none'
        return {
          onFoot: Boolean(e.me?.on),
          promptVisible: Boolean(e.social?.promptVisible),
          promptHidden,
          routeStops: e.delivery?.routeStops?.length ?? 0,
        }
      })
      if (!postHud.onFoot) {
        check(!postHud.promptVisible && postHud.promptHidden, `social prompt hidden while flying post-reset (promptVisible=${postHud.promptVisible}, hidden=${postHud.promptHidden})`)
      }
      check(postHud.routeStops === 0, `no stale DoorSmash GPS route active post-reset (routeStops=${postHud.routeStops})`)
      notes.push(`soak=${soakS}s resets=${resetCycles} heap=${memBefore ?? '-'}->${memAfter ?? '-'}MB`)
      await checkSocialPromptClearOfBody(page, check, 'post-reset-soak')
      if (target !== 'city') {
        const left = await page.evaluate(() => { const s = globalThis.engine.world.stats; return { wanted: s.wanted, stale: s.stale, dropping: globalThis.engine.dropping } })
        check(left.wanted === 0 && left.stale === 0, `nothing of the world is left to make after the resets (${left.wanted} sectors asked for, ${left.stale} stale)`)
        // (A warning: after a whole sweep one thing stays counted as falling through both resets, so \`still\` waits
        // out its 45 s each time. A fresh page's reset leaves none. Not a fault of the picture; #255 has it.)
        check(left.dropping === 0, `nothing is left falling after the resets (${left.dropping})`, true)
        await blackHole(page, check, 'after the resets')
      }
      await snap('post-reset-soak', true)
      if (target !== 'city') {
        // Last of the sweep, the hour set already: the Pyramid's face at the two hours its stripes are strongest.
        const speckle = await pyramidSpeckle(page, [14, 15.5])
        check(Math.max(...speckle) <= PYRAMID_SPECKLE_MOST, `the Pyramid's face is one tone in the afternoon's sun (speckle ${speckle.join(', ')} of its pixels at 14:00, 15:30; at most ${PYRAMID_SPECKLE_MOST})`)
        await snap('pyramid-afternoon', false)
        await page.evaluate(() => { globalThis.engine.hour = 14 })
      }
    },
  },
]

function buildSummaryMarkdown(report) {
  const lines = []
  lines.push(`# Voxelwright QA Mega-Sweep Summary`)
  lines.push('')
  lines.push(`- **Target**: \`${report.target}\` (\`${report.targetUrl}\`)`)
  lines.push(`- **Run at**: ${report.ranAt} (${(report.durationMs / 1000).toFixed(1)} s)`)
  lines.push(`- **Viewports**: ${report.viewports.map((v) => v.viewport).join(', ')}`)
  lines.push(`- **Totals**: ${report.totals.pass} PASS · ${report.totals.warn} WARN · ${report.totals.fail} FAIL · ${report.totals.anomalies} anomalies · ${report.totals.errors} runtime/net/console errors`)
  lines.push('')

  for (const vp of report.viewports) {
    lines.push(`## Viewport: \`${vp.viewport}\` (${vp.width}×${vp.height} @ ${vp.dpr}x)`)
    lines.push('')
    if (vp.contactSheet) {
      lines.push(`- **Contact Sheet**: \`${vp.contactSheet.relPath}\` (${vp.contactSheet.width}×${vp.contactSheet.height}, ${vp.contactSheet.tiles} tiles)`)
    }
    lines.push(`- **Boot Time**: ${vp.bootMs} ms · **Session FPS**: p50=${vp.sessionSummary?.fpsP50 ?? '-'} / p95=${vp.sessionSummary?.fpsP95 ?? '-'} · **Worst Gap**: ${vp.sessionSummary?.worstGapMs ?? '-'} ms`)
    lines.push('')
    lines.push(`| # | Scenario | Status | Time | FPS (p50/p95) | Heap MB | Anom | Errors | Shots |`)
    lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`)
    for (const s of vp.scenarios) {
      const errs = s.pageErrors.length + s.consoleErrors.length + s.networkErrors.length + s.gpuFaults.length
      lines.push(`| ${s.index} | ${s.title} | **${s.status}** | ${(s.durationMs / 1000).toFixed(1)}s | ${s.fpsP50 ?? '-'}/${s.fpsP95 ?? '-'} | ${s.memoryMb ?? '-'} | ${s.anomalies.length} | ${errs} | ${s.shots.length} |`)
    }
    lines.push('')

    const failedChecks = vp.scenarios.flatMap((s) =>
      s.checks.filter((c) => !c.ok).map((c) => `- [${c.warnOnly ? 'WARN' : 'FAIL'}] **#${s.index} ${s.id}**: ${c.what}`)
    )
    if (failedChecks.length) {
      lines.push(`### Findings (${vp.viewport})`)
      lines.push(...failedChecks)
      lines.push('')
    }

    lines.push(`### Screenshot Index (${vp.viewport})`)
    for (const s of vp.scenarios) {
      for (const sh of s.shots) {
        lines.push(`- \`${sh.relPath}\` — #${s.index} ${s.id} (${sh.tag}, mean=${sh.mean}, std=${sh.std}, delta=${sh.delta ?? '-'})`)
      }
    }
    lines.push('')
  }

  if (report.scanClusters.length) {
    lines.push(`## Telemetry Clusters (\`scan.mjs\`)`)
    lines.push('')
    for (const c of report.scanClusters) {
      lines.push(`- \`[${c.severity.toUpperCase()}]\` **${c.id}** (\`${c.kind}\`, ×${c.count}): ${c.title}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export async function runQaSweep(options = {}) {
  const target = options.target || 'city'
  if (!['world', 'sf', 'city'].includes(target)) {
    throw new Error(`Invalid --target "${target}" (expected world|sf|city)`)
  }
  const viewportNames = (options.viewports || 'desktop')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const vn of viewportNames) {
    if (!VIEWPORTS[vn]) throw new Error(`Invalid viewport "${vn}" (expected ${Object.keys(VIEWPORTS).join(', ')})`)
  }
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-qa-sweep-${Date.now()}`))
  const inboxDir = resolve(options.inbox || join(outDir, 'inbox'))
  const parsedSoak = Number(options.soakS)
  const soakS = Number.isFinite(parsedSoak) && options.soakS !== '' && options.soakS !== undefined && options.soakS !== null ? Math.max(0, parsedSoak) : 4
  mkdirSync(join(outDir, 'shots'), { recursive: true })
  mkdirSync(inboxDir, { recursive: true })

  const selectedScenarios = !options.scenarios || options.scenarios === 'all'
    ? SCENARIO_DEFS
    : SCENARIO_DEFS.filter((d) => {
        const wanted = String(options.scenarios).split(',').map((x) => x.trim())
        return wanted.includes(String(d.index)) || wanted.includes(d.id)
      })
  if (!selectedScenarios.length) throw new Error(`No matching scenarios for "${options.scenarios}"`)

  // Start target server (dev serve.mjs for city; static plain() + inbox routes for sf/world)
  let server = null
  let baseUrl = options.url || ''
  let targetPath = '/city?fly=0&scale=0.65'
  if (!baseUrl) {
    if (target === 'city') {
      server = await serve('/dev/null', ['--inbox', inboxDir])
      baseUrl = server.url
      targetPath = '/city?fly=0&scale=0.65'
    } else {
      const defaultDist = target === 'world' ? resolve(here, '..', 'services', 'deploy', 'dist-world') : join(here, 'dist-sf')
      const distDir = resolve(options.dist || defaultDist)
      if (!existsSync(distDir)) {
        throw new Error(`Prebuilt dist directory not found at ${distDir} (pass --dist <dir> or build target first)`)
      }
      const handleInbox = createInboxRoutes(inboxDir, {
        send: (res, code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body) },
        foreign: () => false,
      })
      server = await plain(distDir, '127.0.0.1', 0, {
        extra: (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          if (handleInbox(req, res, url)) return true
          if (req.method !== 'GET' && req.method !== 'HEAD') return false
          const rel = normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, '')
          if (!rel || rel.split(sep).includes('..')) return false
          const file = join(distDir, rel)
          const br = `${file}.br`
          if (existsSync(file) || !existsSync(br)) return false
          if (!/\bbr\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
            res.writeHead(406, { 'Content-Type': 'text/plain', Vary: 'Accept-Encoding' })
            res.end('brotli encoding required')
            return true
          }
          if (!/\.(bay|far|bin|pack)$/.test(rel)) return false
          const size = statSync(br).size
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'br',
            'Content-Length': size,
            'Cache-Control': rel.startsWith(`releases${sep}`) ? 'public, max-age=31536000, immutable' : 'max-age=600',
            Vary: 'Accept-Encoding',
          })
          if (req.method === 'HEAD') res.end()
          else createReadStream(br).pipe(res)
          return true
        },
      })
      baseUrl = server.url
      targetPath = existsSync(join(distDir, 'sf', 'index.html'))
        ? '/sf/index.html?telemetry=1&scale=0.65'
        : '/index.html?telemetry=1&scale=0.65'
    }
  }

  const targetUrl = `${baseUrl}${targetPath}`
  const startedAt = Date.now()
  const releaseTurn = await quiet()
  let turnReleased = false
  const safeRelease = () => {
    if (turnReleased) return
    turnReleased = true
    releaseTurn()
  }
  const ownBrowser = !options.browser
  let activeBrowser = options.browser || null
  const closeBrowser = async (b) => {
    if (!b || !ownBrowser) return
    let closed = false
    await Promise.race([
      b.close().then(() => { closed = true }).catch(() => { closed = true }),
      sleep(5000),
    ])
    if (!closed) {
      try { b.process?.()?.kill('SIGKILL') } catch { /* already gone */ }
    }
  }
  const onSignal = () => {
    safeRelease()
    server?.stop?.()
    if (ownBrowser && activeBrowser) {
      try { activeBrowser.process?.()?.kill('SIGKILL') } catch { /* ignore */ }
    }
    process.exit(130)
  }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, onSignal)

  const viewportReports = []
  try {
    for (const vn of viewportNames) {
      const vp = VIEWPORTS[vn]
      console.log(`\nQA sweep [${target}] viewport=${vp.name} (${vp.width}×${vp.height} @ ${vp.dpr}x)`)
      const contextOpts = {
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.dpr,
        ...(vp.phone ? { isMobile: true, hasTouch: true, screen: { width: vp.width, height: vp.height } } : {}),
      }

      let vpBrowser = options.browser || await chrome()
      if (ownBrowser) activeBrowser = vpBrowser
      try {
        let context = null
        let page = null
        const globalState = {
          networkErrors: [],
          consoleErrors: [],
          pageErrors: [],
          lastThumb: null,
        }
        let bootMs = 0
        const openAndBoot = async (b) => {
          const ctx = await b.newContext(contextOpts)
          const p = await ctx.newPage()
          p.on('pageerror', (e) => globalState.pageErrors.push(e.message))
          p.on('console', (m) => {
            if (m.type() === 'error') globalState.consoleErrors.push(m.text().slice(0, 500))
          })
          p.on('requestfailed', (req) => {
            const u = req.url()
            if (u.endsWith('/favicon.ico')) return
            globalState.networkErrors.push({ type: 'requestfailed', url: u, reason: req.failure()?.errorText || 'failed' })
          })
          p.on('response', (res) => {
            if (res.status() >= 400) {
              const u = res.url()
              if (u.endsWith('/favicon.ico') && res.status() === 404) return
              globalState.networkErrors.push({ type: 'http', status: res.status(), url: u })
            }
          })

          if (vp.phone) {
            const cdp = await ctx.newCDPSession(p)
            await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: vp.safe })
          }

          const bootStart = Date.now()
          await timed({
            check: () => {},
            measure: async () => {
              await p.goto(targetUrl, { waitUntil: 'domcontentloaded' })
              await p.waitForFunction(
                () => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready > 0),
                null,
                { timeout: 90_000 },
              )
              const failedBoot = await p.evaluate(() => document.documentElement?.dataset?.failed === '1').catch(() => false)
              if (!failedBoot) await Promise.race([
                still(p, { limit: 60_000 }).catch(() => {}),
                p.waitForFunction(() => document.documentElement?.dataset?.failed === '1', null, { timeout: 60_000 }).catch(() => {}),
              ])
              bootMs = Date.now() - bootStart
              return bootMs
            },
            passes: () => true,
            say: (ms) => `booted in ${ms} ms`,
            firstAlone: true,
          })
          await sleep(500)
          const failedBoot = await p.evaluate(() => document.documentElement?.dataset?.failed === '1').catch(() => true)
          return { ctx, p, failedBoot }
        }

        // (No retry on a lost device, #255: a loss at boot is a bug a player meets, so every scenario fails on it with
        // the device's own message. test/sf-device-loss.mjs counts losses at boot under load.)
        const booted = await openAndBoot(vpBrowser)
        context = booted.ctx
        page = booted.p

        // When scenario #01 is skipped (e.g. `--scenarios 5`), engage past the SF first view first so
        // gameplay HUD rules (`html:not(.first)`) and street placement are active for subsequent scenarios.
        if (!booted.failedBoot && !selectedScenarios.some((s) => s.index === 1)) {
          const needsEnter = await page.evaluate(() => Boolean(globalThis.engine?.explore && globalThis.engine.explore.state !== 'in')).catch(() => false)
          if (needsEnter) {
            await page.evaluate(() => { void globalThis.engine.explore.go() }).catch(() => {})
            await page.waitForFunction(
              () => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet,
              null,
              { timeout: 90_000 },
            ).catch(() => {})
            await still(page, { limit: 45_000 }).catch(() => {})
          }
        }

        const scenarios = []
        for (const def of selectedScenarios) {
          const res = await runScenario({ page, vp, outDir, target, soakS, globalState }, def)
          scenarios.push(res)
          if (await page.evaluate(() => document.documentElement?.dataset?.failed === '1').catch(() => false)) {
            break
          }
        }

        // Flush telemetry session into sweep inbox so scanInbox clusters all detected anomalies
        await page.evaluate(() => globalThis.engine?.recorder?.flush?.('qa-sweep', false)).catch(() => false)
        const finalTel = await readTelemetry(page)
        await context.close()

        // Build labeled 4-column contact sheet for this viewport
        const tiles = []
        for (const s of scenarios) {
          for (const sh of s.shots) {
            const isAnomShot = sh.tag.startsWith('anomaly-') || sh.tag === 'exception'
            tiles.push({
              label: `#${String(s.index).padStart(2, '0')} ${s.id}`,
              sub: sh.tag,
              status: isAnomShot ? 'ANOM' : s.status,
              fps: s.fpsP50,
              anomalies: s.anomalies.length,
              path: sh.path,
            })
          }
        }
        const passCnt = scenarios.filter((s) => s.status === 'PASS').length
        const warnCnt = scenarios.filter((s) => s.status === 'WARN').length
        const failCnt = scenarios.filter((s) => s.status === 'FAIL').length
        const sheetPath = join(outDir, `contact-sheet-${vp.name}.png`)
        const sheetInfo = tiles.length
          ? await renderContactSheet(vpBrowser, tiles, {
              viewportName: vp.name,
              target,
              outPath: sheetPath,
              summaryLine: `${passCnt} PASS · ${warnCnt} WARN · ${failCnt} FAIL · boot ${bootMs}ms · p50 ${finalTel.summary?.fpsP50 ?? '-'}fps · ${new Date().toISOString()}`,
            })
          : null

        viewportReports.push({
          viewport: vp.name,
          width: vp.width,
          height: vp.height,
          dpr: vp.dpr,
          safe: vp.safe,
          bootMs,
          sessionSummary: finalTel.summary ?? null,
          totalPageErrors: globalState.pageErrors.length,
          totalConsoleErrors: globalState.consoleErrors.length,
          totalNetworkErrors: globalState.networkErrors.length,
          contactSheet: sheetInfo ? { ...sheetInfo, relPath: basename(sheetPath) } : null,
          scenarios,
        })
      } finally {
        await closeBrowser(vpBrowser)
        if (ownBrowser) {
          activeBrowser = null
          if (viewportNames.length > 1) await sleep(3000)
        }
      }
    }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.removeListener(sig, onSignal)
    // Release GPU turn and close HTTP server immediately so downstream shutdown never blocks other runs
    server?.stop?.()
    safeRelease()
  }

  const scan = scanInbox(inboxDir, { since: 'all' })
  const allScenarios = viewportReports.flatMap((v) => v.scenarios)
  const totals = {
    scenarios: allScenarios.length,
    pass: allScenarios.filter((s) => s.status === 'PASS').length,
    warn: allScenarios.filter((s) => s.status === 'WARN').length,
    fail: allScenarios.filter((s) => s.status === 'FAIL').length,
    anomalies: allScenarios.reduce((n, s) => n + s.anomalies.length, 0),
    errors: allScenarios.reduce((n, s) => n + s.pageErrors.length + s.consoleErrors.length + s.networkErrors.length + s.gpuFaults.length, 0),
  }

  const report = {
    version: 1,
    ranAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    target,
    targetUrl,
    outDir,
    soakS,
    totals,
    viewports: viewportReports,
    scanClusters: scan.clusters,
  }

  const reportPath = join(outDir, 'qa-report.json')
  const summaryPath = join(outDir, 'summary.md')
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  writeFileSync(summaryPath, buildSummaryMarkdown(report))

  return { report, reportPath, summaryPath }
}

// Keep `quiet` imported & exported so callers/tests can confirm GPU turn arbitration integration.
export { quiet, turn }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { report, reportPath, summaryPath } = await runQaSweep({
    target: arg('target', 'city'),
    dist: arg('dist', ''),
    viewports: arg('viewports', 'desktop'),
    out: arg('out', ''),
    soakS: Number(arg('soak-s', '4')),
    scenarios: arg('scenarios', 'all'),
    inbox: arg('inbox', ''),
    url: arg('url', ''),
  })
  const t = report.totals
  console.log(`\nQA sweep finished in ${(report.durationMs / 1000).toFixed(1)} s`)
  console.log(`  totals:  ${t.pass} PASS · ${t.warn} WARN · ${t.fail} FAIL · ${t.anomalies} anomalies · ${t.errors} errors`)
  console.log(`  report:  ${reportPath}`)
  console.log(`  summary: ${summaryPath}`)
  for (const vp of report.viewports) {
    if (vp.contactSheet) {
      const kb = Math.round(statSync(vp.contactSheet.path).size / 1024)
      console.log(`  sheet:   ${vp.contactSheet.path} (${vp.contactSheet.width}×${vp.contactSheet.height}, ${kb} KB, ${vp.contactSheet.tiles} tiles)`)
    }
  }
  process.exit(has('strict') && t.fail > 0 ? 1 : 0)
}
