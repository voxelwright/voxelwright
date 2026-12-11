// Real headless Chrome WebGPU verification for engine/page/volumetric-clouds.ts (#165).
//
// Exercises the standalone temporally amortized volumetric 3D cloud compute engine on the real GPU:
//   - Init verification: 64^3 3D shape LUT, 32^3 3D detail LUT, 128^2 2D weather LUT populated & non-degenerate
//   - Test 1: Clear sky (coverage = 0.0 -> transmittance ~ 1.0, radiance ~ 0.0) vs overcast/broken
//             (coverage = 0.65 -> meanTransmittance < 0.80, sunlit cloud tops, zero NaN/Inf)
//   - Test 2: Dual-lobe HG silver lining (solar forward-scatter >> anti-solar back-scatter on identical
//             cloud edges) & solar elevation tinting (sunset R/B ratio >> noon R/B ratio)
//   - Test 3: Camera below (0.05 km), inside (2.2 km), and above (12 km) curved Earth cloud shell +
//             16-frame 4x4 Bayer temporal convergence, flight/pan reprojection, and reset full-frame fill
//   - Test 4: Dynamic resolution switching (0.50x, 0.75x, 1.00x) with 0 reallocs, VOLUMETRIC_CLOUDS_WGSL
//             composite verification, 0 WebGPU faults, and 1280x720 timestamp-query GPU timing (ms)
//   - Test 5: Cloud edge continuity & anti-grain gate (#1096): verifies zero 4x4 Bayer block staircase
//             and zero 2-px bilinear/IGN grain across both 60 fps and slow-frame wind drift, plus `--png`
//             offline check on full-res SF captures
//
//   node engine/test/volumetric-clouds.mjs [--headed] [--png <frame.png>]
import { readFileSync } from 'node:fs'
import { arg, start } from './kit.mjs'
import { decodePng } from './sf-towers.mjs'

/**
 * Measures cloud-edge 8-px block-boundary steps (4x4 cloud texels at 2x upsample), 2-px
 * odd/even grain, and 4-/8-px periodic lattice spectral peaks along cloud edges in the
 * upper sky band of a full-res SF capture PNG (#1096).
 */
export function measurePngCloudEdges(pngBuf) {
  const { w, h, data } = decodePng(pngBuf)
  const yMax = Math.floor(h * 0.22)
  const ySpecMax = Math.floor(h * 0.32)
  const luma = new Float32Array(w * (ySpecMax + 4))
  for (let y = 0; y < ySpecMax + 4; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      luma[y * w + x] = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
    }
  }
  const px = new Float64Array(8), py = new Float64Array(8)
  const cx = new Float64Array(8), cy = new Float64Array(8)
  let samples = 0
  for (let y = 2; y < yMax - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = (y * w + x) * 4
      if (data[i + 2] < 100) continue
      let lo = 255, hi = 0
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const L = luma[(y + dy) * w + (x + dx)]
          if (L < lo) lo = L
          if (L > hi) hi = L
        }
      }
      const range = hi - lo
      if (range < 4 || range > 65) continue
      const gx = Math.abs(luma[y * w + x + 1] - luma[y * w + x])
      const gy = Math.abs(luma[(y + 1) * w + x] - luma[y * w + x])
      if (gx > 18 || gy > 18) continue
      px[x & 7] += gx; cx[x & 7]++
      py[y & 7] += gy; cy[y & 7]++
      samples++
    }
  }
  const xm = Array.from(px, (v, k) => v / Math.max(1, cx[k]))
  const ym = Array.from(py, (v, k) => v / Math.max(1, cy[k]))
  const xBlock = xm[7] / (xm.slice(0, 7).reduce((a, b) => a + b, 0) / 7 || 1e-9)
  const yBlock = ym[7] / (ym.slice(0, 7).reduce((a, b) => a + b, 0) / 7 || 1e-9)
  const symOE = (m) => {
    const odd = m[1] + m[3] + m[5] + m[7]
    const even = m[0] + m[2] + m[4] + m[6]
    if (odd <= 1e-9 && even <= 1e-9) return 1
    return Math.max(odd, even) / Math.max(Math.min(odd, even), 1e-9)
  }
  const xOE = symOE(xm)
  const yOE = symOE(ym)

  // Spectral peak at 4-px (k=8) and 8-px (k=4) periods in 32x8 cloud-edge patches (excludes hard building edges).
  const clean = new Uint8Array(w * (ySpecMax + 4))
  for (let y = 3; y < ySpecMax - 3; y++) {
    for (let x = 3; x < w - 3; x++) {
      if (data[(y * w + x) * 4 + 2] < 95) continue
      let lo = 255, hi = 0, maxStep = 0
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const idx = (y + dy) * w + (x + dx)
          const L = luma[idx]
          if (L < lo) lo = L
          if (L > hi) hi = L
          const s = Math.max(Math.abs(luma[idx + 1] - L), Math.abs(luma[idx + w] - L))
          if (s > maxStep) maxStep = s
        }
      }
      const range = hi - lo
      if (range >= 3 && range <= 55 && maxStep <= 10) clean[y * w + x] = 1
    }
  }
  const W = 32
  const cosT = Array.from({ length: 10 }, (_, k) => Float64Array.from({ length: W }, (_, n) => Math.cos((2 * Math.PI * k * n) / W)))
  const sinT = Array.from({ length: 10 }, (_, k) => Float64Array.from({ length: W }, (_, n) => Math.sin((2 * Math.PI * k * n) / W)))
  const peaks = []
  for (let y = 4; y + 8 < ySpecMax - 4; y += 8) {
    for (let x = 4; x + W < w - 4; x += 16) {
      let cnt = 0
      for (let dy = 0; dy < 8; dy++) for (let n = 0; n < W; n++) cnt += clean[(y + dy) * w + x + n]
      if (cnt < 8 * W * 0.75) continue
      const mag = new Float64Array(10)
      for (let dy = 0; dy < 8; dy++) {
        const row = (y + dy) * w + x
        for (let k = 3; k <= 9; k++) {
          let re = 0, im = 0
          for (let n = 0; n < W; n++) {
            const hp = luma[row + n] - 0.5 * (luma[row + n - 1] + luma[row + n + 1])
            re += hp * cosT[k][n]; im += hp * sinT[k][n]
          }
          mag[k] += Math.hypot(re, im) / W
        }
      }
      const bg4 = 0.5 * (mag[3] + mag[5])
      const bg8 = 0.5 * (mag[7] + mag[9])
      let p = 0
      if (bg4 > 0.01) p = Math.max(p, mag[4] / bg4)
      if (bg8 > 0.01) p = Math.max(p, mag[8] / bg8)
      if (p > 0) peaks.push(p)
    }
  }
  for (let x = 4; x + 8 < w - 4; x += 8) {
    for (let y = 4; y + W < ySpecMax - 4; y += 16) {
      let cnt = 0
      for (let dx = 0; dx < 8; dx++) for (let n = 0; n < W; n++) cnt += clean[(y + n) * w + x + dx]
      if (cnt < 8 * W * 0.75) continue
      const mag = new Float64Array(10)
      for (let dx = 0; dx < 8; dx++) {
        for (let k = 3; k <= 9; k++) {
          let re = 0, im = 0
          for (let n = 0; n < W; n++) {
            const idx = (y + n) * w + x + dx
            const hp = luma[idx] - 0.5 * (luma[idx - w] + luma[idx + w])
            re += hp * cosT[k][n]; im += hp * sinT[k][n]
          }
          mag[k] += Math.hypot(re, im) / W
        }
      }
      const bg4 = 0.5 * (mag[3] + mag[5])
      const bg8 = 0.5 * (mag[7] + mag[9])
      let p = 0
      if (bg4 > 0.01) p = Math.max(p, mag[4] / bg4)
      if (bg8 > 0.01) p = Math.max(p, mag[8] / bg8)
      if (p > 0) peaks.push(p)
    }
  }
  peaks.sort((a, b) => a - b)
  const latticeP95 = peaks.length ? peaks[Math.floor(peaks.length * 0.95)] : 0

  return {
    samples,
    blockPeak: +Math.max(xBlock, yBlock).toFixed(3),
    oddEven: +Math.max(xOE, yOE).toFixed(3),
    latticePatches: peaks.length,
    latticeP95: +latticeP95.toFixed(2),
  }
}

const pngArg = arg('png', '')
if (pngArg) {
  const m = measurePngCloudEdges(readFileSync(pngArg))
  const ok = m.samples >= 5000 && m.blockPeak < 1.20 && m.oddEven < 1.35 && m.latticePatches >= 40 && m.latticeP95 < 2.00
  console.log(`${ok ? 'ok  ' : 'FAIL'} cloud-edges ${pngArg}: samples=${m.samples}, blockPeak=${m.blockPeak} (< 1.20), oddEven=${m.oddEven} (< 1.35), latticeP95=${m.latticeP95} (< 2.00) [patches=${m.latticePatches}]`)
  process.exit(ok ? 0 : 1)
}

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [800, 600], dpr: 1 })
  const harnessUrl = `${url}/volumetric-clouds-test.html`
  await page.route(harnessUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><html><head><meta charset="utf-8"><title>volumetric-clouds test</title></head><body></body></html>',
    }),
  )
  await page.goto(harnessUrl)

  const report = await page.evaluate(async () => {
    /** @type {any} */
    const gpuMod = await import('/probe/gpu.ts')
    /** @type {any} */
    const cloudsMod = await import('/page/volumetric-clouds.ts')

    const gpu = await gpuMod.openGpu()
    const { device } = gpu

    const MAX_W = 1280
    const MAX_H = 720
    const clouds = await cloudsMod.createVolumetricClouds(device, [MAX_W, MAX_H])

    // IEEE 754 binary16 -> float32 decoder for reading back rgba16float cloud output textures.
    const f16ToF32 = (h) => {
      const s = (h & 0x8000) ? -1 : 1
      const e = (h >> 10) & 0x1f
      const f = h & 0x03ff
      if (e === 0) return s * Math.pow(2, -14) * (f / 1024)
      if (e === 31) return f === 0 ? s * Infinity : NaN
      return s * Math.pow(2, e - 15) * (1 + f / 1024)
    }

    const unit = (x, y, z) => {
      const l = Math.hypot(x, y, z) || 1
      return [x / l, y / l, z / l]
    }
    const cross = (a, b) => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ]
    const basisFromForward = (fwd) => {
      const f = unit(fwd[0], fwd[1], fwd[2])
      const refUp = Math.abs(f[1]) > 0.95 ? [0, 0, -1] : [0, 1, 0]
      const r = unit(...cross(f, refUp))
      const u = cross(r, f)
      return { cameraForward: f, cameraRight: r, cameraUp: u }
    }
    const sunAtDeg = (deg, azimZ = -1) => {
      const rad = (deg * Math.PI) / 180
      return [0, Math.sin(rad), Math.cos(rad) * azimZ]
    }
    const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

    async function readRgba16Rect(tex, width, height) {
      const bytesPerRow = Math.ceil((width * 8) / 256) * 256
      const buf = device.createBuffer({
        size: bytesPerRow * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [width, height, 1])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(buf.getMappedRange().slice(0))
      buf.unmap()
      buf.destroy()

      const stride = bytesPerRow / 2
      const data = new Float32Array(width * height * 4)
      let nonFinite = 0
      let negative = 0
      let transSum = 0
      let lumaSum = 0
      let maxLuma = 0
      let rSum = 0
      let gSum = 0
      let bSum = 0
      let cloudPixels = 0
      let edgeLumaSum = 0
      let edgeCount = 0
      let maxEdgeLuma = 0
      let litR = 0
      let litB = 0
      let litCount = 0

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const src = y * stride + x * 4
          const dst = (y * width + x) * 4
          const r = f16ToF32(u16[src + 0])
          const g = f16ToF32(u16[src + 1])
          const b = f16ToF32(u16[src + 2])
          const a = f16ToF32(u16[src + 3])
          data[dst + 0] = r
          data[dst + 1] = g
          data[dst + 2] = b
          data[dst + 3] = a

          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
            nonFinite++
            continue
          }
          if (r < -1e-5 || g < -1e-5 || b < -1e-5 || a < -1e-5 || a > 1.001) {
            negative++
          }
          const yLum = luma(r, g, b)
          transSum += a
          lumaSum += yLum
          rSum += r
          gSum += g
          bSum += b
          if (yLum > maxLuma) maxLuma = yLum
          if (a < 0.92) {
            cloudPixels++
            litR += r
            litB += b
            litCount++
          }
          if (a > 0.15 && a < 0.92) {
            edgeLumaSum += yLum
            edgeCount++
            if (yLum > maxEdgeLuma) maxEdgeLuma = yLum
          }
        }
      }

      const n = Math.max(1, width * height)
      return {
        data,
        width,
        height,
        nonFinite,
        negative,
        meanTransmittance: transSum / n,
        meanLuma: lumaSum / n,
        maxLuma,
        meanRgb: [rSum / n, gSum / n, bSum / n],
        cloudFraction: cloudPixels / n,
        edgeMeanLuma: edgeCount > 0 ? edgeLumaSum / edgeCount : 0,
        maxEdgeLuma,
        edgeCount,
        litMeanR: litCount > 0 ? litR / litCount : 0,
        litMeanB: litCount > 0 ? litB / litCount : 0,
        litRBRatio: litCount > 0 && litB > 1e-6 ? litR / litB : 0,
      }
    }

    async function readRgba8Tex(tex, w, h, zSlice = 0) {
      const bytesPerRow = Math.ceil((w * 4) / 256) * 256
      const buf = device.createBuffer({
        size: bytesPerRow * h,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer(
        { texture: tex, origin: [0, 0, zSlice] },
        { buffer: buf, bytesPerRow },
        [w, h, 1],
      )
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const u8 = new Uint8Array(buf.getMappedRange().slice(0))
      buf.unmap()
      buf.destroy()
      let minR = 255, maxR = 0, sumR = 0
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = u8[y * bytesPerRow + x * 4]
          if (v < minR) minR = v
          if (v > maxR) maxR = v
          sumR += v
        }
      }
      return { minR: minR / 255, maxR: maxR / 255, meanR: sumR / (w * h * 255) }
    }

    // Verify precomputed LUT textures were generated ONCE at init and contain real noise variation.
    await device.queue.onSubmittedWorkDone()
    const shapeStats = await readRgba8Tex(clouds.shapeNoiseTexture, 64, 64, 17)
    const detailStats = await readRgba8Tex(clouds.detailNoiseTexture, 32, 32, 9)
    const weatherStats = await readRgba8Tex(clouds.weatherTexture, 128, 128, 0)

    const tanHalf = Math.tan((60 * Math.PI) / 360)
    const upCam = basisFromForward([0, 0.42, -0.9075])

    function runFrame(params) {
      const enc = device.createCommandEncoder()
      clouds.update(enc, params)
      device.queue.submit([enc.finish()])
    }

    // ── Test 1: Clear Sky (coverage = 0.0) vs Broken/Overcast (coverage = 0.65) ──
    const testSize = [640, 360] // quarter-res = 320x180
    const cloudW = 320
    const cloudH = 180

    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 0.05, 0],
      ...upCam,
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(55),
      coverage: 0.0,
      time: 0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const clearRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 0.05, 0],
      ...upCam,
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(55),
      coverage: 0.65,
      time: 0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const overcastRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    // ── Test 2: Silver Lining Forward Scattering & Sun Elevation Warmth Shift ──
    // Keep camera fixed on the exact same cloud patch and flip sunDir between solar (+forward)
    // and anti-solar (-forward) at identical elevation to isolate HG silver lining cleanly.
    const silverCam = basisFromForward([0, 0.40, -0.9165])
    const sunForward = sunAtDeg(24, -1) // aligned with camera look direction -> cosTheta ~ 1.0
    const sunBehind = sunAtDeg(24, 1) // opposite azimuth, same 24 deg elevation -> anti-solar

    runFrame({
      renderSize: testSize,
      cameraPosKm: [4.2, 0.05, -2.5],
      ...silverCam,
      tanHalfFovY: tanHalf,
      sunDir: sunForward,
      coverage: 0.65,
      time: 0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const towardSunRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    runFrame({
      renderSize: testSize,
      cameraPosKm: [4.2, 0.05, -2.5],
      ...silverCam,
      tanHalfFovY: tanHalf,
      sunDir: sunBehind,
      coverage: 0.65,
      time: 0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const antiSolarRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    // Noon (60 deg) vs Sunset (3 deg) warmth shift on identical cloud field.
    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 0.05, 0],
      ...upCam,
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(60, -1),
      coverage: 0.65,
      time: 0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const noonRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 0.05, 0],
      ...upCam,
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(3, -1),
      coverage: 0.65,
      time: 0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const sunsetRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    // ── Test 3: Below (0.05 km), Inside (2.2 km), Above (12 km) + 16-Frame Convergence ──
    // 3A. Reference full-frame reset render at 0.05 km.
    const convParams = {
      renderSize: testSize,
      cameraPosKm: [1.5, 0.05, -1.0],
      ...upCam,
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(50, -1),
      coverage: 0.65,
      time: 12.0,
    }
    runFrame({ ...convParams, reset: true })
    await device.queue.onSubmittedWorkDone()
    const resetRefRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)
    const statsBefore16 = clouds.stats()

    // 3B. Seed history with clear sky (coverage = 0.0, reset = true), then switch to coverage = 0.65
    //     WITHOUT reset and run 16 amortized frames so all 16 Bayer sub-pixels populate from scratch.
    runFrame({ ...convParams, coverage: 0.0, reset: true })
    const fullBefore16 = clouds.stats().fullFrames
    const amortBefore16 = clouds.stats().amortizedFrames
    const visitedBayers = new Set()
    for (let f = 0; f < 16; f++) {
      runFrame({ ...convParams, reset: false })
      visitedBayers.add(clouds.stats().bayerIndex)
    }
    await device.queue.onSubmittedWorkDone()
    const after16Res = await readRgba16Rect(clouds.texture, cloudW, cloudH)
    const statsAfter16 = clouds.stats()

    // Compute per-subpixel-bucket (4x4 = 16 buckets) transmittance means & variance + MAE vs reset ref.
    const bucketTransSum = new Float64Array(16)
    const bucketLumaSum = new Float64Array(16)
    const bucketCounts = new Uint32Array(16)
    let maeTrans = 0
    let maeLuma = 0
    for (let y = 0; y < cloudH; y++) {
      for (let x = 0; x < cloudW; x++) {
        const idx = (y * cloudW + x) * 4
        const bIdx = (y & 3) * 4 + (x & 3)
        const a = after16Res.data[idx + 3]
        const l = luma(after16Res.data[idx], after16Res.data[idx + 1], after16Res.data[idx + 2])
        const refA = resetRefRes.data[idx + 3]
        const refL = luma(resetRefRes.data[idx], resetRefRes.data[idx + 1], resetRefRes.data[idx + 2])
        bucketTransSum[bIdx] += a
        bucketLumaSum[bIdx] += l
        bucketCounts[bIdx]++
        maeTrans += Math.abs(a - refA)
        maeLuma += Math.abs(l - refL)
      }
    }
    const bucketTransMeans = Array.from({ length: 16 }, (_, i) => bucketTransSum[i] / bucketCounts[i])
    const bucketLumaMeans = Array.from({ length: 16 }, (_, i) => bucketLumaSum[i] / bucketCounts[i])
    const meanBT = bucketTransMeans.reduce((s, v) => s + v, 0) / 16
    const maxSubpixelSpreadTrans = Math.max(...bucketTransMeans) - Math.min(...bucketTransMeans)
    const subpixelStdTrans = Math.sqrt(
      bucketTransMeans.reduce((s, v) => s + (v - meanBT) * (v - meanBT), 0) / 16,
    )
    const allBucketsPopulated = bucketTransMeans.every((m) => m < 0.85)
    maeTrans /= cloudW * cloudH
    maeLuma /= cloudW * cloudH

    // 3C. Reprojection stability under camera pan + flight translation (8 amortized frames).
    for (let f = 0; f < 8; f++) {
      const yaw = f * 0.045
      const panCam = basisFromForward([Math.sin(yaw), 0.35, -Math.cos(yaw)])
      runFrame({
        renderSize: testSize,
        cameraPosKm: [1.5 + f * 0.12, 0.05 + f * 0.05, -1.0 - f * 0.18],
        ...panCam,
        tanHalfFovY: tanHalf,
        sunDir: sunAtDeg(48, -1),
        coverage: 0.65,
        time: 12.0 + f * 0.05,
        reset: false,
      })
    }
    await device.queue.onSubmittedWorkDone()
    const panFlightRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    // 3D. Camera altitudes: Below (0.05 km), Inside (2.2 km), Above (12.0 km looking down).
    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 0.05, 0],
      ...basisFromForward([0, 0.42, -0.9075]),
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(50, -1),
      coverage: 0.65,
      time: 5.0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const altBelowRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 2.2, 0],
      ...basisFromForward([0, 0.0, -1.0]),
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(50, -1),
      coverage: 0.65,
      time: 5.0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const altInsideRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    runFrame({
      renderSize: testSize,
      cameraPosKm: [0, 12.0, 0],
      ...basisFromForward([0, -0.52, -0.854]),
      tanHalfFovY: tanHalf,
      sunDir: sunAtDeg(50, -1),
      coverage: 0.65,
      time: 5.0,
      reset: true,
    })
    await device.queue.onSubmittedWorkDone()
    const altAboveRes = await readRgba16Rect(clouds.texture, cloudW, cloudH)

    // ── Test 4: VOLUMETRIC_CLOUDS_WGSL Composite + Dynamic Resolution + 1280x720 GPU Timing ──
    const probeWgsl = /* wgsl */ `
${cloudsMod.VOLUMETRIC_CLOUDS_WGSL}
${cloudsMod.volumetricCloudsBindings(0, 0)}
@group(0) @binding(3) var<storage, read_write> outBuf: array<vec4f, 4>;

@compute @workgroup_size(1, 1, 1)
fn main() {
  let c0 = sampleVolumetricClouds(vec2f(0.5, 0.5));
  let skyCol = vec3f(0.25, 0.45, 0.85);
  let comp = compositeVolumetricClouds(skyCol, vec2f(0.5, 0.5));
  let cCorner = sampleVolumetricClouds(vec2f(0.99, 0.99));
  outBuf[0] = c0;
  outBuf[1] = vec4f(comp, 1.0);
  outBuf[2] = vec4f(skyCol * c0.a + c0.rgb, 1.0);
  outBuf[3] = cCorner;
}
`
    const probeMod = await gpuMod.shader(device, 'vol-clouds-composite-probe', probeWgsl)
    const probePipe = await device.createComputePipelineAsync({
      label: 'vol-clouds-composite-probe',
      layout: 'auto',
      compute: { module: probeMod, entryPoint: 'main' },
    })
    const probeOutBuf = device.createBuffer({
      size: 4 * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    const probeReadBuf = device.createBuffer({
      size: 4 * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })

    // Switch renderSize across 0.50x (640x360), 0.75x (960x540), 1.00x (1280x720) and verify 0 reallocs.
    const scaleSizes = [
      [Math.round(MAX_W * 0.5), Math.round(MAX_H * 0.5)],
      [Math.round(MAX_W * 0.75), Math.round(MAX_H * 0.75)],
      [MAX_W, MAX_H],
      [Math.round(MAX_W * 0.5), Math.round(MAX_H * 0.5)],
      [MAX_W, MAX_H],
    ]
    const dynamicChecks = []
    for (const sz of scaleSizes) {
      for (let k = 0; k < 4; k++) {
        runFrame({
          renderSize: sz,
          cameraPosKm: [0, 0.05, 0],
          ...upCam,
          tanHalfFovY: tanHalf,
          sunDir: sunAtDeg(50, -1),
          coverage: 0.65,
          time: 20.0 + k * 0.1,
          reset: false,
        })
      }
      await device.queue.onSubmittedWorkDone()
      const cw = Math.ceil(sz[0] / 2)
      const ch = Math.ceil(sz[1] / 2)
      const r = await readRgba16Rect(clouds.texture, cw, ch)
      dynamicChecks.push({
        renderSize: sz,
        cloudSize: [cw, ch],
        nonFinite: r.nonFinite,
        negative: r.negative,
        meanTransmittance: r.meanTransmittance,
        reallocs: clouds.stats().reallocs,
      })
    }

    // Run VOLUMETRIC_CLOUDS_WGSL probe against latest 1280x720 cloud output.
    {
      const probeBg = device.createBindGroup({
        layout: probePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: clouds.view },
          { binding: 1, resource: clouds.sampler },
          { binding: 2, resource: { buffer: clouds.compositeUniforms } },
          { binding: 3, resource: { buffer: probeOutBuf } },
        ],
      })
      const enc = device.createCommandEncoder()
      const p = enc.beginComputePass()
      p.setPipeline(probePipe)
      p.setBindGroup(0, probeBg)
      p.dispatchWorkgroups(1, 1, 1)
      p.end()
      enc.copyBufferToBuffer(probeOutBuf, 0, probeReadBuf, 0, 4 * 16)
      device.queue.submit([enc.finish()])
      await probeReadBuf.mapAsync(GPUMapMode.READ)
    }
    const probeVals = new Float32Array(probeReadBuf.getMappedRange().slice(0))
    probeReadBuf.unmap()
    probeOutBuf.destroy()
    probeReadBuf.destroy()
    const compositeDiff = Math.max(
      Math.abs(probeVals[4] - probeVals[8]),
      Math.abs(probeVals[5] - probeVals[9]),
      Math.abs(probeVals[6] - probeVals[10]),
    )
    const probeAllFinite = Array.from(probeVals).every((v) => Number.isFinite(v))

    // Measure amortized per-frame GPU time (trace + reproject) at 1280x720 via timestamp-query.
    let gpuTiming = null
    if (gpu.canTime) {
      const N_FRAMES = 32 // two complete 16-frame 4x4 Bayer cycles
      const querySet = device.createQuerySet({ type: 'timestamp', count: 4 })
      const resolved = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      })
      const readBuf = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })

      // Warmup 4 amortized frames at 1280x720
      for (let i = 0; i < 4; i++) {
        runFrame({
          renderSize: [MAX_W, MAX_H],
          cameraPosKm: [0, 0.05, 0],
          ...upCam,
          tanHalfFovY: tanHalf,
          sunDir: sunAtDeg(50, -1),
          coverage: 0.65,
          time: 30.0 + i * 0.016,
          reset: false,
        })
      }
      await device.queue.onSubmittedWorkDone()

      const traceSamples = []
      const reprojectSamples = []
      const totalSamples = []
      for (let i = 0; i < N_FRAMES; i++) {
        const enc = device.createCommandEncoder()
        clouds.update(enc, {
          renderSize: [MAX_W, MAX_H],
          cameraPosKm: [0, 0.05, 0],
          ...upCam,
          tanHalfFovY: tanHalf,
          sunDir: sunAtDeg(50, -1),
          coverage: 0.65,
          time: 31.0 + i * 0.016,
          reset: false,
          timestampWrites: {
            trace: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
            reproject: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
          },
        })
        enc.resolveQuerySet(querySet, 0, 4, resolved, 0)
        enc.copyBufferToBuffer(resolved, 0, readBuf, 0, 32)
        device.queue.submit([enc.finish()])
        await readBuf.mapAsync(GPUMapMode.READ)
        const ts = new BigUint64Array(readBuf.getMappedRange().slice(0))
        readBuf.unmap()
        if (ts[1] >= ts[0] && ts[3] >= ts[2]) {
          const tMs = Number(ts[1] - ts[0]) / 1e6
          const rMs = Number(ts[3] - ts[2]) / 1e6
          traceSamples.push(tMs)
          reprojectSamples.push(rMs)
          totalSamples.push(tMs + rMs)
        }
      }
      querySet.destroy()
      resolved.destroy()
      readBuf.destroy()

      const median = (arr) => {
        const s = [...arr].sort((a, b) => a - b)
        return s.length ? s[s.length >> 1] : null
      }
      const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null)
      gpuTiming = {
        samples: totalSamples.length,
        traceMedianMs: median(traceSamples),
        reprojectMedianMs: median(reprojectSamples),
        totalMedianMs: median(totalSamples),
        totalMeanMs: mean(totalSamples),
      }
    }

    // ── Test 5: Cloud Edge Continuity & Anti-Grain Gate (#1096) ────────────────
    // Verifies that amortized reprojection and sampleVolumetricClouds() upsampling produce smooth,
    // continuous cloud edges without 4x4 Bayer block steps (8-px full-res) or 2-px grain at both
    // 60 fps and slow-frame wind drift (0.25 s/frame).
    const UPSAMPLE_W = MAX_W
    const UPSAMPLE_H = 360
    const upsampleWgsl = /* wgsl */ `
${cloudsMod.VOLUMETRIC_CLOUDS_WGSL}
${cloudsMod.volumetricCloudsBindings(0, 0)}
@group(0) @binding(3) var<storage, read_write> alphaOut: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${UPSAMPLE_W}u || gid.y >= ${UPSAMPLE_H}u) { return; }
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(${MAX_W}.0, ${MAX_H}.0);
  let c = sampleVolumetricClouds(uv);
  alphaOut[gid.y * ${UPSAMPLE_W}u + gid.x] = clamp(1.0 - c.a, 0.0, 1.0);
}
`
    const upsampleMod = await gpuMod.shader(device, 'vol-clouds-upsample-probe', upsampleWgsl)
    const upsamplePipe = await device.createComputePipelineAsync({
      label: 'vol-clouds-upsample-probe',
      layout: 'auto',
      compute: { module: upsampleMod, entryPoint: 'main' },
    })
    const upsampleBytes = UPSAMPLE_W * UPSAMPLE_H * 4
    const upsampleGpuBuf = device.createBuffer({
      size: upsampleBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    const upsampleReadBuf = device.createBuffer({
      size: upsampleBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })

    const pierYaw = (112 * Math.PI) / 180
    const pierPitch = (-5 * Math.PI) / 180
    const pierCam = basisFromForward([
      Math.sin(pierYaw) * Math.cos(pierPitch),
      Math.sin(pierPitch),
      -Math.cos(pierYaw) * Math.cos(pierPitch),
    ])
    const measureEdgeContinuity = async (dtSec) => {
      const edgeParams = {
        renderSize: [MAX_W, MAX_H],
        cameraPosKm: [53.39, 0.0105, 66.565],
        ...pierCam,
        tanHalfFovY: Math.tan((31 * Math.PI) / 180),
        sunDir: [0.2, 0.78, 0.59],
        coverage: 0.56,
        densityScale: 7.4,
        cloudType: 0.78,
        detailErosion: 0.36,
      }
      runFrame({ ...edgeParams, time: 30.0, reset: true })
      for (let f = 1; f <= 32; f++) {
        runFrame({ ...edgeParams, time: 30.0 + f * dtSec, reset: false })
      }
      const enc = device.createCommandEncoder()
      const uBg = device.createBindGroup({
        layout: upsamplePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: clouds.view },
          { binding: 1, resource: clouds.sampler },
          { binding: 2, resource: { buffer: clouds.compositeUniforms } },
          { binding: 3, resource: { buffer: upsampleGpuBuf } },
        ],
      })
      const up = enc.beginComputePass()
      up.setPipeline(upsamplePipe)
      up.setBindGroup(0, uBg)
      up.dispatchWorkgroups(Math.ceil(UPSAMPLE_W / 8), Math.ceil(UPSAMPLE_H / 8))
      up.end()
      enc.copyBufferToBuffer(upsampleGpuBuf, 0, upsampleReadBuf, 0, upsampleBytes)
      device.queue.submit([enc.finish()])

      const maskRes = await readRgba16Rect(clouds.texture, MAX_W / 2, MAX_H / 2)
      await upsampleReadBuf.mapAsync(GPUMapMode.READ)
      const fullAlpha = new Float32Array(upsampleReadBuf.getMappedRange().slice(0))
      upsampleReadBuf.unmap()

      // 1) Half-res cloud-mask 4x4 Bayer block-boundary step ratio.
      const mw = maskRes.width, mh = maskRes.height >> 1
      const bx = new Float64Array(4), by = new Float64Array(4)
      const bcx = new Float64Array(4), bcy = new Float64Array(4)
      for (let y = 1; y < mh - 1; y++) {
        for (let x = 1; x < mw - 1; x++) {
          const a = 1 - maskRes.data[(y * mw + x) * 4 + 3]
          const ax = 1 - maskRes.data[(y * mw + x + 1) * 4 + 3]
          const ay = 1 - maskRes.data[((y + 1) * mw + x) * 4 + 3]
          if (a > 0.02 || ax > 0.02) { bx[x & 3] += Math.abs(ax - a); bcx[x & 3]++ }
          if (a > 0.02 || ay > 0.02) { by[y & 3] += Math.abs(ay - a); bcy[y & 3]++ }
        }
      }
      const xm4 = Array.from(bx, (v, i) => v / Math.max(1, bcx[i]))
      const ym4 = Array.from(by, (v, i) => v / Math.max(1, bcy[i]))
      const blockStep4 = Math.max(
        xm4[3] / ((xm4[0] + xm4[1] + xm4[2]) / 3 || 1e-9),
        ym4[3] / ((ym4[0] + ym4[1] + ym4[2]) / 3 || 1e-9),
      )

      // 2) Full-res upsampled 8-px block-boundary peak & 2-px odd/even grain ratio on cloud edges.
      const fx = new Float64Array(8), fy = new Float64Array(8)
      const fcx = new Float64Array(8), fcy = new Float64Array(8)
      let edgePx = 0
      for (let y = 2; y < UPSAMPLE_H - 2; y++) {
        for (let x = 2; x < UPSAMPLE_W - 2; x++) {
          const a = fullAlpha[y * UPSAMPLE_W + x]
          const ax = fullAlpha[y * UPSAMPLE_W + x + 1]
          const ay = fullAlpha[(y + 1) * UPSAMPLE_W + x]
          if (a > 0.02 && a < 0.98) {
            fx[x & 7] += Math.abs(ax - a); fcx[x & 7]++
            fy[y & 7] += Math.abs(ay - a); fcy[y & 7]++
            edgePx++
          }
        }
      }
      const xm8 = Array.from(fx, (v, i) => v / Math.max(1, fcx[i]))
      const ym8 = Array.from(fy, (v, i) => v / Math.max(1, fcy[i]))
      const blockPeak8 = Math.max(
        xm8[7] / (xm8.slice(0, 7).reduce((s, v) => s + v, 0) / 7 || 1e-9),
        ym8[7] / (ym8.slice(0, 7).reduce((s, v) => s + v, 0) / 7 || 1e-9),
      )
      const symOE8 = (m) => {
        const odd = m[1] + m[3] + m[5] + m[7]
        const even = m[0] + m[2] + m[4] + m[6]
        if (odd <= 1e-9 && even <= 1e-9) return 1
        return Math.max(odd, even) / Math.max(Math.min(odd, even), 1e-9)
      }
      const oddEven2 = Math.max(symOE8(xm8), symOE8(ym8))
      return { edgePx, blockStep4, blockPeak8, oddEven2 }
    }

    const edge60 = await measureEdgeContinuity(1 / 60)
    const edgeSlow = await measureEdgeContinuity(0.25)
    upsampleGpuBuf.destroy()
    upsampleReadBuf.destroy()

    // ── Test 6: Ground-Truth Reference Fidelity & Spectral Lattice Gate (#1096 r2) ──
    // Renders pier-day and golden-hour at ultrawide aspect (1280x488, matching 3384x1289) against a
    // full-resolution, every-pixel-traced, no-history 8-phase jitter-averaged reference, weighted by
    // the same horizon elevFade = smoothstep(0.004, 0.065, rd.y) applied by compositeSky(). Measures:
    //   1) cloud-mask alpha RMSE & normalized radiance RMSE (catches smears, wind drift, blur, holes)
    //   2) cloud-edge sharpness ratio & normalized gradient error (catches out-of-focus blur & smears)
    //   3) 32x8 patch 4-px & 8-px local spectral lattice peak (catches Bayer lattice & comb fringes)
    const GT_W = 1280
    const GT_H = 488
    const refClouds = await cloudsMod.createVolumetricClouds(device, [GT_W * 2, GT_H * 2])
    const gtProbeWgsl = /* wgsl */ `
${cloudsMod.VOLUMETRIC_CLOUDS_WGSL}
${cloudsMod.volumetricCloudsBindings(0, 0)}
@group(0) @binding(3) var<storage, read_write> rgbaOut: array<vec4f>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${GT_W}u || gid.y >= ${GT_H}u) { return; }
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(${GT_W}.0, ${GT_H}.0);
  let c = sampleVolumetricClouds(uv);
  rgbaOut[gid.y * ${GT_W}u + gid.x] = vec4f(c.rgb, clamp(1.0 - c.a, 0.0, 1.0));
}
`
    const gtProbeMod = await gpuMod.shader(device, 'vol-clouds-gt-probe', gtProbeWgsl)
    const gtProbePipe = await device.createComputePipelineAsync({
      label: 'vol-clouds-gt-probe',
      layout: 'auto',
      compute: { module: gtProbeMod, entryPoint: 'main' },
    })
    const gtBytes = GT_W * GT_H * 16
    const gtGpuBuf = device.createBuffer({ size: gtBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const gtReadBuf = device.createBuffer({ size: gtBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    const camFromYawPitch = (yawDeg, pitchDeg) => {
      const y = (yawDeg * Math.PI) / 180
      const p = (pitchDeg * Math.PI) / 180
      return basisFromForward([Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)])
    }
    const sunFromHour = (h) => {
      const a = ((((h % 24) + 24) % 24 - 6) / 12) * Math.PI
      const ca = Math.cos(a), sa = Math.sin(a)
      return unit(ca * 0.8 + sa * -0.27, sa * 0.9, ca * 0.6 + sa * 0.36)
    }

    const gtW = 32
    const gtCos = Array.from({ length: 10 }, (_, k) => Float64Array.from({ length: gtW }, (_, n) => Math.cos((2 * Math.PI * k * n) / gtW)))
    const gtSin = Array.from({ length: 10 }, (_, k) => Float64Array.from({ length: gtW }, (_, n) => Math.sin((2 * Math.PI * k * n) / gtW)))
    const measureAlphaLattice = (alphaBuf, w, h) => {
      const gX = new Float64Array(10), gY = new Float64Array(10)
      const peaks = []
      for (let y = 2; y + 8 < h - 2; y += 8) {
        for (let x = 2; x + gtW < w - 2; x += 16) {
          let lo = 1, hi = 0
          for (let dy = 0; dy < 8; dy++) for (let n = 0; n < gtW; n++) {
            const v = alphaBuf[(y + dy) * w + x + n]
            if (v < lo) lo = v
            if (v > hi) hi = v
          }
          if (hi - lo < 0.05) continue
          const mag = new Float64Array(10)
          for (let dy = 0; dy < 8; dy++) {
            const row = (y + dy) * w + x
            for (let k = 3; k <= 9; k++) {
              let re = 0, im = 0
              for (let n = 0; n < gtW; n++) {
                const hp = alphaBuf[row + n] - 0.5 * (alphaBuf[row + n - 1] + alphaBuf[row + n + 1])
                re += hp * gtCos[k][n]; im += hp * gtSin[k][n]
              }
              const m = Math.hypot(re, im) / gtW
              mag[k] += m; gX[k] += m
            }
          }
          const bg4 = 0.5 * (mag[3] + mag[5])
          const bg8 = 0.5 * (mag[7] + mag[9])
          if (bg4 > 1e-4 && bg8 > 1e-4) peaks.push(Math.max(mag[4] / bg4, mag[8] / bg8))
        }
      }
      for (let x = 2; x + 8 < w - 2; x += 8) {
        for (let y = 2; y + gtW < h - 2; y += 16) {
          let lo = 1, hi = 0
          for (let dx = 0; dx < 8; dx++) for (let n = 0; n < gtW; n++) {
            const v = alphaBuf[(y + n) * w + x + dx]
            if (v < lo) lo = v
            if (v > hi) hi = v
          }
          if (hi - lo < 0.05) continue
          const mag = new Float64Array(10)
          for (let dx = 0; dx < 8; dx++) {
            for (let k = 3; k <= 9; k++) {
              let re = 0, im = 0
              for (let n = 0; n < gtW; n++) {
                const idx = (y + n) * w + x + dx
                const hp = alphaBuf[idx] - 0.5 * (alphaBuf[idx - w] + alphaBuf[idx + w])
                re += hp * gtCos[k][n]; im += hp * gtSin[k][n]
              }
              const m = Math.hypot(re, im) / gtW
              mag[k] += m; gY[k] += m
            }
          }
          const bg4 = 0.5 * (mag[3] + mag[5])
          const bg8 = 0.5 * (mag[7] + mag[9])
          if (bg4 > 1e-4 && bg8 > 1e-4) peaks.push(Math.max(mag[4] / bg4, mag[8] / bg8))
        }
      }
      peaks.sort((a, b) => a - b)
      const gPeak = Math.max(
        gX[4] / (0.5 * (gX[3] + gX[5]) + 1e-9),
        gX[8] / (0.5 * (gX[7] + gX[9]) + 1e-9),
        gY[4] / (0.5 * (gY[3] + gY[5]) + 1e-9),
        gY[8] / (0.5 * (gY[7] + gY[9]) + 1e-9),
      )
      return {
        patches: peaks.length,
        gPeak,
        p95: peaks.length ? peaks[Math.floor(peaks.length * 0.95)] : 0,
      }
    }

    const smoothstep = (e0, e1, x) => {
      const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
      return t * t * (3 - 2 * t)
    }
    const measureGroundTruth = async (name, baseParams, dtSec, nFrames) => {
      const t0 = 30.0
      const tEnd = t0 + nFrames * dtSec
      const elevFade = new Float32Array(GT_W * GT_H)
      for (let y = 0; y < GT_H; y++) {
        const ndcY = 1 - ((y + 0.5) / GT_H) * 2
        for (let x = 0; x < GT_W; x++) {
          const ndcX = ((x + 0.5) / GT_W) * 2 - 1
          const rx = baseParams.cameraForward[0] + baseParams.cameraRight[0] * ndcX * baseParams.tanHalfFovY * baseParams.aspect + baseParams.cameraUp[0] * ndcY * baseParams.tanHalfFovY
          const ry = baseParams.cameraForward[1] + baseParams.cameraRight[1] * ndcX * baseParams.tanHalfFovY * baseParams.aspect + baseParams.cameraUp[1] * ndcY * baseParams.tanHalfFovY
          const rz = baseParams.cameraForward[2] + baseParams.cameraRight[2] * ndcX * baseParams.tanHalfFovY * baseParams.aspect + baseParams.cameraUp[2] * ndcY * baseParams.tanHalfFovY
          elevFade[y * GT_W + x] = smoothstep(0.004, 0.065, ry / Math.hypot(rx, ry, rz))
        }
      }

      // 1) Reference: full-resolution (GT_W x GT_H), every pixel traced, no history, 8 jitter phases averaged at tEnd.
      const N_REF = 8
      const refRgba = new Float64Array(GT_W * GT_H * 4)
      for (let p = 0; p < N_REF; p++) {
        if (p > 0) {
          const enc = device.createCommandEncoder()
          for (let d = 0; d < 15; d++) {
            refClouds.update(enc, { ...baseParams, renderSize: [2, 2], coverage: 0, time: tEnd, reset: false })
          }
          device.queue.submit([enc.finish()])
        }
        const enc = device.createCommandEncoder()
        refClouds.update(enc, { ...baseParams, renderSize: [GT_W * 2, GT_H * 2], time: tEnd, reset: true })
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
        const raw = await readRgba16Rect(refClouds.texture, GT_W, GT_H)
        for (let i = 0; i < GT_W * GT_H; i++) {
          const ef = elevFade[i]
          refRgba[i * 4 + 0] += (raw.data[i * 4 + 0] * ef) / N_REF
          refRgba[i * 4 + 1] += (raw.data[i * 4 + 1] * ef) / N_REF
          refRgba[i * 4 + 2] += (raw.data[i * 4 + 2] * ef) / N_REF
          refRgba[i * 4 + 3] += (clamp01(1 - raw.data[i * 4 + 3]) * ef) / N_REF
        }
      }

      // 2) Production: reset at t0, run nFrames amortized frames at dtSec, upsample at GT_W x GT_H.
      runFrame({ ...baseParams, renderSize: [GT_W, GT_H], time: t0, reset: true })
      for (let f = 1; f <= nFrames; f++) {
        runFrame({ ...baseParams, renderSize: [GT_W, GT_H], time: t0 + f * dtSec, reset: false })
      }
      const enc = device.createCommandEncoder()
      const bg = device.createBindGroup({
        layout: gtProbePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: clouds.view },
          { binding: 1, resource: clouds.sampler },
          { binding: 2, resource: { buffer: clouds.compositeUniforms } },
          { binding: 3, resource: { buffer: gtGpuBuf } },
        ],
      })
      const pass = enc.beginComputePass()
      pass.setPipeline(gtProbePipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(Math.ceil(GT_W / 8), Math.ceil(GT_H / 8))
      pass.end()
      enc.copyBufferToBuffer(gtGpuBuf, 0, gtReadBuf, 0, gtBytes)
      device.queue.submit([enc.finish()])
      await gtReadBuf.mapAsync(GPUMapMode.READ)
      const prodRgba = new Float32Array(gtReadBuf.getMappedRange().slice(0))
      gtReadBuf.unmap()

      const refAlpha = new Float32Array(GT_W * GT_H)
      const prodAlpha = new Float32Array(GT_W * GT_H)
      let maskCount = 0, aErrSq = 0, rgbErrSq = 0
      for (let i = 0; i < GT_W * GT_H; i++) {
        const ef = elevFade[i]
        const ra = refRgba[i * 4 + 3]
        const pa = prodRgba[i * 4 + 3] * ef
        refAlpha[i] = ra
        prodAlpha[i] = pa
        if (ra > 0.02 || pa > 0.02) {
          maskCount++
          const da = pa - ra
          aErrSq += da * da
          const dr = prodRgba[i * 4 + 0] * ef - refRgba[i * 4 + 0]
          const dg = prodRgba[i * 4 + 1] * ef - refRgba[i * 4 + 1]
          const db = prodRgba[i * 4 + 2] * ef - refRgba[i * 4 + 2]
          const refMag = Math.hypot(refRgba[i * 4 + 0], refRgba[i * 4 + 1], refRgba[i * 4 + 2]) / Math.sqrt(3)
          const denom = 0.25 + refMag
          rgbErrSq += (dr * dr + dg * dg + db * db) / (3 * denom * denom)
        }
      }
      let refGradSq = 0, prodGradSq = 0, diffGradSq = 0
      for (let y = 1; y < GT_H - 1; y++) {
        for (let x = 1; x < GT_W - 1; x++) {
          const i = y * GT_W + x
          if (refAlpha[i] <= 0.02 && prodAlpha[i] <= 0.02) continue
          const rgx = 0.5 * (refAlpha[i + 1] - refAlpha[i - 1])
          const rgy = 0.5 * (refAlpha[i + GT_W] - refAlpha[i - GT_W])
          const pgx = 0.5 * (prodAlpha[i + 1] - prodAlpha[i - 1])
          const pgy = 0.5 * (prodAlpha[i + GT_W] - prodAlpha[i - GT_W])
          refGradSq += rgx * rgx + rgy * rgy
          prodGradSq += pgx * pgx + pgy * pgy
          diffGradSq += (pgx - rgx) * (pgx - rgx) + (pgy - rgy) * (pgy - rgy)
        }
      }
      const refLat = measureAlphaLattice(refAlpha, GT_W, GT_H)
      const prodLat = measureAlphaLattice(prodAlpha, GT_W, GT_H)
      // Shaded-lobe dynamic range (#1096): intrinsic cloud luma p90 / p15 over opaque cloud pixels
      // (catches flat unshaded cloud bodies & washed-out golden-hour ovals).
      const lobeLumas = []
      for (let i = 0; i < GT_W * GT_H; i++) {
        const ef = elevFade[i]
        const a = prodRgba[i * 4 + 3]
        if (ef > 0.5 && a > 0.35) {
          lobeLumas.push((0.2126 * prodRgba[i * 4 + 0] + 0.7152 * prodRgba[i * 4 + 1] + 0.0722 * prodRgba[i * 4 + 2]) / a)
        }
      }
      lobeLumas.sort((a, b) => a - b)
      const lobeP15 = lobeLumas.length ? lobeLumas[Math.floor(lobeLumas.length * 0.15)] : 0
      const lobeP90 = lobeLumas.length ? lobeLumas[Math.floor(lobeLumas.length * 0.90)] : 0
      const lobeContrast = lobeP15 > 1e-5 ? lobeP90 / lobeP15 : 0
      return {
        name,
        slow: dtSec >= 0.5,
        maskCount,
        alphaRmse: Math.sqrt(aErrSq / Math.max(1, maskCount)),
        rgbRmse: Math.sqrt(rgbErrSq / Math.max(1, maskCount)),
        sharpnessRatio: Math.sqrt(prodGradSq / Math.max(1e-9, refGradSq)),
        gradErr: Math.sqrt(diffGradSq / Math.max(1e-9, refGradSq)),
        refLatticeGPeak: refLat.gPeak,
        prodLatticeGPeak: prodLat.gPeak,
        refLatticeP95: refLat.p95,
        prodLatticeP95: prodLat.p95,
        latticePatches: prodLat.patches,
        lobeSamples: lobeLumas.length,
        lobeContrast,
      }
    }
    const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)

    const gtPierBase = {
      cameraPosKm: [53.39, 0.0105, 66.565],
      ...camFromYawPitch(112, -5),
      tanHalfFovY: Math.tan((31 * Math.PI) / 180),
      aspect: 3384 / 1289,
      sunDir: sunFromHour(12.5),
      coverage: 0.62,
      densityScale: 7.4,
      cloudType: 0.78,
      detailErosion: 0.36,
    }
    const gtGoldenBase = {
      cameraPosKm: [51.9216, 0.0284, 66.1757],
      ...camFromYawPitch(138, 5),
      tanHalfFovY: Math.tan((28 * Math.PI) / 180),
      aspect: 3384 / 1289,
      sunDir: sunFromHour(17.55),
      coverage: 0.62,
      densityScale: 7.4,
      cloudType: 0.78,
      detailErosion: 0.36,
      silverLiningG: 0.58,
    }

    const gtCases = [
      await measureGroundTruth('pier-day@60fps', gtPierBase, 1 / 60, 48),
      await measureGroundTruth('pier-day@4fps', gtPierBase, 0.25, 32),
      await measureGroundTruth('golden-hour@60fps', gtGoldenBase, 1 / 60, 48),
      await measureGroundTruth('golden-hour@4fps', gtGoldenBase, 0.25, 32),
      await measureGroundTruth('golden-hour@3s-stall', gtGoldenBase, 3.0, 12),
    ]
    gtGpuBuf.destroy()
    gtReadBuf.destroy()
    refClouds.destroy()

    const finalStats = clouds.stats()
    clouds.destroy()

    return {
      canTime: gpu.canTime,
      faults: [...gpu.faults],
      lutStats: { shapeStats, detailStats, weatherStats },
      test1: {
        clear: {
          meanTransmittance: clearRes.meanTransmittance,
          meanLuma: clearRes.meanLuma,
          maxLuma: clearRes.maxLuma,
          nonFinite: clearRes.nonFinite,
          negative: clearRes.negative,
        },
        overcast: {
          meanTransmittance: overcastRes.meanTransmittance,
          meanLuma: overcastRes.meanLuma,
          maxLuma: overcastRes.maxLuma,
          cloudFraction: overcastRes.cloudFraction,
          nonFinite: overcastRes.nonFinite,
          negative: overcastRes.negative,
        },
      },
      test2: {
        towardSun: {
          meanLuma: towardSunRes.meanLuma,
          edgeMeanLuma: towardSunRes.edgeMeanLuma,
          maxEdgeLuma: towardSunRes.maxEdgeLuma,
          maxLuma: towardSunRes.maxLuma,
          edgeCount: towardSunRes.edgeCount,
          nonFinite: towardSunRes.nonFinite,
        },
        antiSolar: {
          meanLuma: antiSolarRes.meanLuma,
          edgeMeanLuma: antiSolarRes.edgeMeanLuma,
          maxEdgeLuma: antiSolarRes.maxEdgeLuma,
          maxLuma: antiSolarRes.maxLuma,
          edgeCount: antiSolarRes.edgeCount,
          nonFinite: antiSolarRes.nonFinite,
        },
        noon: {
          meanTransmittance: noonRes.meanTransmittance,
          litRBRatio: noonRes.litRBRatio,
          meanRgb: noonRes.meanRgb,
          nonFinite: noonRes.nonFinite,
        },
        sunset: {
          meanTransmittance: sunsetRes.meanTransmittance,
          litRBRatio: sunsetRes.litRBRatio,
          meanRgb: sunsetRes.meanRgb,
          nonFinite: sunsetRes.nonFinite,
        },
      },
      test3: {
        visitedBayerCount: visitedBayers.size,
        fullDeltaDuring16: statsAfter16.fullFrames - fullBefore16,
        amortDeltaDuring16: statsAfter16.amortizedFrames - amortBefore16,
        resetImmediateTrans: resetRefRes.meanTransmittance,
        after16Trans: after16Res.meanTransmittance,
        allBucketsPopulated,
        subpixelStdTrans,
        maxSubpixelSpreadTrans,
        maeTrans,
        maeLuma,
        after16NonFinite: after16Res.nonFinite,
        panFlight: {
          meanTransmittance: panFlightRes.meanTransmittance,
          meanLuma: panFlightRes.meanLuma,
          nonFinite: panFlightRes.nonFinite,
          negative: panFlightRes.negative,
        },
        below: {
          meanTransmittance: altBelowRes.meanTransmittance,
          meanLuma: altBelowRes.meanLuma,
          maxLuma: altBelowRes.maxLuma,
          nonFinite: altBelowRes.nonFinite,
        },
        inside: {
          meanTransmittance: altInsideRes.meanTransmittance,
          meanLuma: altInsideRes.meanLuma,
          maxLuma: altInsideRes.maxLuma,
          nonFinite: altInsideRes.nonFinite,
        },
        above: {
          meanTransmittance: altAboveRes.meanTransmittance,
          meanLuma: altAboveRes.meanLuma,
          maxLuma: altAboveRes.maxLuma,
          nonFinite: altAboveRes.nonFinite,
        },
      },
      test4: {
        dynamicChecks,
        reallocs: finalStats.reallocs,
        vramBytes: finalStats.vramBytes,
        compositeDiff,
        probeAllFinite,
        gpuTiming,
      },
      test5: { edge60, edgeSlow },
      test6: { gtCases },
      statsBefore16,
    }
  })

  // ── Assertions & Diagnostics ───────────────────────────────────────────────
  console.log('Volumetric 3D Clouds WebGPU verification:')
  check(report.faults.length === 0, `zero WebGPU faults (${report.faults.length}: ${report.faults.join('; ')})`)

  // Precomputed LUTs populated
  const { shapeStats, detailStats, weatherStats } = report.lutStats
  check(
    shapeStats.maxR - shapeStats.minR > 0.25 && detailStats.maxR - detailStats.minR > 0.25 && weatherStats.maxR - weatherStats.minR > 0.25,
    `precomputed LUTs populated (shape=${shapeStats.minR.toFixed(2)}..${shapeStats.maxR.toFixed(2)}, detail=${detailStats.minR.toFixed(2)}..${detailStats.maxR.toFixed(2)}, weather=${weatherStats.minR.toFixed(2)}..${weatherStats.maxR.toFixed(2)})`,
  )

  // Test 1: Clear Sky vs Overcast Coverage
  const { clear, overcast } = report.test1
  check(
    clear.nonFinite === 0 && clear.negative === 0 && clear.meanTransmittance > 0.999 && clear.maxLuma < 1e-4,
    `Test 1 clear sky (cov=0.0): meanTrans=${clear.meanTransmittance.toFixed(4)}, maxLuma=${clear.maxLuma.toFixed(6)}, nonFinite=${clear.nonFinite}`,
  )
  check(
    overcast.nonFinite === 0 && overcast.negative === 0 && overcast.meanTransmittance < 0.80 && overcast.maxLuma > 0.5,
    `Test 1 broken/overcast (cov=0.65): meanTrans=${overcast.meanTransmittance.toFixed(4)}, meanLuma=${overcast.meanLuma.toFixed(3)}, maxLuma=${overcast.maxLuma.toFixed(3)}, cloudFrac=${(overcast.cloudFraction * 100).toFixed(1)}%`,
  )

  // Test 2: Silver Lining Forward Scattering & Sun Elevation Warmth Shift
  const { towardSun, antiSolar, noon, sunset } = report.test2
  const silverRatio = towardSun.edgeMeanLuma / Math.max(antiSolar.edgeMeanLuma, 1e-5)
  const peakSilverRatio = towardSun.maxEdgeLuma / Math.max(antiSolar.maxEdgeLuma, 1e-5)
  check(
    towardSun.nonFinite === 0 && antiSolar.nonFinite === 0 && towardSun.edgeCount > 50 && silverRatio > 1.8 && peakSilverRatio > 2.0,
    `Test 2 HG silver lining: towardSun edgeLuma=${towardSun.edgeMeanLuma.toFixed(3)} (peak ${towardSun.maxEdgeLuma.toFixed(2)}) vs antiSolar=${antiSolar.edgeMeanLuma.toFixed(3)} (peak ${antiSolar.maxEdgeLuma.toFixed(2)}), ratio=${silverRatio.toFixed(2)}x (peak ${peakSilverRatio.toFixed(2)}x)`,
  )
  const sunsetShiftRatio = sunset.litRBRatio / Math.max(noon.litRBRatio, 1e-5)
  check(
    noon.nonFinite === 0 && sunset.nonFinite === 0 && sunset.litRBRatio > 1.8 && sunsetShiftRatio > 1.8,
    `Test 2 sun elevation warmth: noon R/B=${noon.litRBRatio.toFixed(3)} -> sunset R/B=${sunset.litRBRatio.toFixed(3)} (${sunsetShiftRatio.toFixed(2)}x warmer)`,
  )

  // Test 3: 16-Frame Temporal Convergence + Below / Inside / Above Cloud Layer
  const t3 = report.test3
  check(
    t3.visitedBayerCount === 16 && t3.fullDeltaDuring16 === 0 && t3.amortDeltaDuring16 === 16,
    `Test 3 4x4 Bayer schedule: visited=${t3.visitedBayerCount}/16 unique sub-pixels, fullFrames+=${t3.fullDeltaDuring16}, amortizedFrames+=${t3.amortDeltaDuring16}`,
  )
  check(
    t3.after16NonFinite === 0 && t3.allBucketsPopulated && t3.subpixelStdTrans < 0.04 && t3.maeTrans < 0.08 && t3.resetImmediateTrans < 0.80,
    `Test 3 16-frame convergence: resetRefTrans=${t3.resetImmediateTrans.toFixed(4)}, after16Trans=${t3.after16Trans.toFixed(4)}, subpixelStd=${t3.subpixelStdTrans.toFixed(4)}, spread=${t3.maxSubpixelSpreadTrans.toFixed(4)}, maeTrans=${t3.maeTrans.toFixed(4)}`,
  )
  check(
    t3.panFlight.nonFinite === 0 && t3.panFlight.negative === 0 && t3.panFlight.meanTransmittance < 0.90,
    `Test 3 pan+flight reprojection: meanTrans=${t3.panFlight.meanTransmittance.toFixed(4)}, meanLuma=${t3.panFlight.meanLuma.toFixed(3)}, nonFinite=${t3.panFlight.nonFinite}`,
  )
  check(
    t3.below.nonFinite === 0 && t3.below.meanTransmittance < 0.80 && t3.below.maxLuma > 0.3,
    `Test 3 camera BELOW (0.05 km): meanTrans=${t3.below.meanTransmittance.toFixed(4)}, meanLuma=${t3.below.meanLuma.toFixed(3)}, maxLuma=${t3.below.maxLuma.toFixed(2)}`,
  )
  check(
    t3.inside.nonFinite === 0 && t3.inside.meanTransmittance < 0.80 && t3.inside.maxLuma > 0.2,
    `Test 3 camera INSIDE (2.2 km): meanTrans=${t3.inside.meanTransmittance.toFixed(4)}, meanLuma=${t3.inside.meanLuma.toFixed(3)}, maxLuma=${t3.inside.maxLuma.toFixed(2)}`,
  )
  check(
    t3.above.nonFinite === 0 && t3.above.meanTransmittance < 0.80 && t3.above.maxLuma > 0.3,
    `Test 3 camera ABOVE (12 km): meanTrans=${t3.above.meanTransmittance.toFixed(4)}, meanLuma=${t3.above.meanLuma.toFixed(3)}, maxLuma=${t3.above.maxLuma.toFixed(2)}`,
  )

  // Test 4: Dynamic Resolution (0.50x, 0.75x, 1.00x) + VOLUMETRIC_CLOUDS_WGSL + GPU Performance
  const t4 = report.test4
  const dynClean = t4.dynamicChecks.every((d) => d.nonFinite === 0 && d.negative === 0 && d.reallocs === 0 && d.meanTransmittance < 0.85)
  check(
    dynClean && t4.reallocs === 0,
    `Test 4 dynamic resolution (0.50x/0.75x/1.00x): reallocs=${t4.reallocs}, vram=${(t4.vramBytes / (1024 * 1024)).toFixed(2)} MB`,
  )
  check(
    t4.probeAllFinite && t4.compositeDiff < 1e-4,
    `Test 4 VOLUMETRIC_CLOUDS_WGSL composite probe: diff=${t4.compositeDiff.toExponential(2)}, finite=${t4.probeAllFinite}`,
  )
  if (report.canTime && t4.gpuTiming && t4.gpuTiming.totalMedianMs !== null) {
    const gt = t4.gpuTiming
    check(
      gt.samples >= 16 && gt.totalMedianMs > 0 && gt.totalMedianMs < 5.0,
      `Test 4 GPU timing @ 1280x720 (timestamp-query, n=${gt.samples}): trace=${gt.traceMedianMs.toFixed(3)} ms, reproject=${gt.reprojectMedianMs.toFixed(3)} ms, total=${gt.totalMedianMs.toFixed(3)} ms (mean ${gt.totalMeanMs.toFixed(3)} ms)`,
    )
  } else {
    console.log('  (timestamp-query not available on this adapter)')
  }

  // Test 5: Cloud Edge Continuity & Anti-Grain Gate (#1096)
  const { edge60, edgeSlow } = report.test5
  check(
    edge60.edgePx > 5000 && edge60.blockStep4 < 1.18 && edge60.blockPeak8 < 1.15 && edge60.oddEven2 < 1.25,
    `Test 5 cloud edges @ 60 fps: blockStep4=${edge60.blockStep4.toFixed(3)} (< 1.18), blockPeak8=${edge60.blockPeak8.toFixed(3)} (< 1.15), oddEven2=${edge60.oddEven2.toFixed(3)} (< 1.25) [edgePx=${edge60.edgePx}]`,
  )
  check(
    edgeSlow.edgePx > 5000 && edgeSlow.blockStep4 < 1.18 && edgeSlow.blockPeak8 < 1.15 && edgeSlow.oddEven2 < 1.25,
    `Test 5 cloud edges @ 4 fps wind: blockStep4=${edgeSlow.blockStep4.toFixed(3)} (< 1.18), blockPeak8=${edgeSlow.blockPeak8.toFixed(3)} (< 1.15), oddEven2=${edgeSlow.oddEven2.toFixed(3)} (< 1.25) [edgePx=${edgeSlow.edgePx}]`,
  )

  // Test 6: Ground-Truth Reference Fidelity & 4-/8-px Spectral Lattice Gate (#1096 r2)
  // Bounds come from the full-res jitter-averaged reference (elevFaded identically to compositeSky):
  //   - alphaRmse < 0.050 and rgbRmse < 0.130 (catches smears, wind drift, and holes)
  //   - sharpnessRatio in [0.78, 1.25] and gradErr < 0.60 (catches out-of-focus blur and smears)
  //   - prodLatticeGPeak < 1.12 and prodLatticeP95 < 2.25
  //     (catches 4- and 8-px Bayer lattice & comb fringes across 60 fps, 4 fps, and 3 s stalls)
  for (const gt of report.test6.gtCases) {
    const gradLimit = gt.slow ? 0.65 : 0.60
    check(
      gt.maskCount > 5000 &&
        gt.alphaRmse < 0.050 &&
        gt.rgbRmse < 0.130 &&
        gt.sharpnessRatio >= 0.78 &&
        gt.sharpnessRatio <= 1.25 &&
        gt.gradErr < gradLimit &&
        gt.prodLatticeGPeak < 1.12 &&
        gt.prodLatticeP95 < 2.25 &&
        gt.lobeSamples >= 200 &&
        gt.lobeContrast >= 1.90,
      `Test 6 GT ${gt.name}: alphaRmse=${gt.alphaRmse.toFixed(4)} (< 0.050), rgbRmse=${gt.rgbRmse.toFixed(4)} (< 0.130), sharp=${gt.sharpnessRatio.toFixed(2)} (0.78..1.25), gradErr=${gt.gradErr.toFixed(3)} (< ${gradLimit.toFixed(3)}), gPeak=${gt.prodLatticeGPeak.toFixed(3)} (< 1.12, ref=${gt.refLatticeGPeak.toFixed(3)}), latticeP95=${gt.prodLatticeP95.toFixed(2)} (< 2.25, ref=${gt.refLatticeP95.toFixed(2)}), lobe=${gt.lobeContrast.toFixed(2)}x (>= 1.90) [mask=${gt.maskCount}, patches=${gt.latticePatches}]`,
    )
  }
} catch (e) {
  failures.push(String(e))
}

await finish('volumetric-clouds')
