// Columbus Ave golden-hour skyline separation, asphalt clipping, and sunset/midday color invariants (#810, #835):
//   1. At 07:05 sunrise (?tier=desktop), downhill Columbus Ave asphalt has zero specular clipping (R=255 count == 0).
//   2. At 07:05 sunrise, skyline silhouette contrast around the Transamerica Pyramid & adjacent downtown rooftops
//      stays crisply separated (>= 2.55 mean edge gradient).
//   3. At 17.7 sunset, the shaded street stays warm-neutral without lavender/cobalt drift (B/R <= 1.05).
//   4. At 12.5 midday, clear-day froxel haze is off and asphalt has zero clipping.
//
//   node engine/test/golden-hour-skyline.mjs
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CHROME, has, here, loadPlaywright, shotBuffer, still, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { plain } from '../player/serve.mjs'
import { decodePng } from './sf-towers.mjs'

const { chromium } = await loadPlaywright()
const dist = join(here, 'dist-sf')
const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

if (!has('no-build') && !existsSync(join(dist, 'sf/index.html'))) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs')], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) {
    console.error(built.stdout + built.stderr)
    process.exit(1)
  }
}

const site = await plain(dist, '127.0.0.1')
const back = await turn()
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  await mirrorPage(context)
  const page = await context.newPage()
  await page.goto(`${site.url}/sf/index.html?tier=desktop&fly=0&fire=0&people=0&sound=0&music=0&boards=0&street=0`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine?.world?.stats, null, { timeout: 120_000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #minimap { display: none }' })

  const pyr = await page.evaluate(() => {
    const e = globalThis.engine
    const b = (e.march.beacons || []).find((x) => x.night && x.night[7] > 0 && !(x.night[8] > 0))
    return b ? { x: b.at[0] / 10, z: b.at[2] / 10 } : null
  })
  check(Boolean(pyr), 'found Transamerica Pyramid beacon in SF realm')

  if (pyr) {
    await page.evaluate(({ px, pz }) => {
      const e = globalThis.engine
      const cx = px - 420
      const cz = pz - 360
      const g = e.ground(cx, cz)
      const yaw = Math.atan2(px - cx, -(pz - cz))
      Object.assign(e.pose, { x: cx, y: g + 8, z: cz, yaw, pitch: 0.06 })
      e.fog = 0
      e.rain = 0
    }, { px: pyr.x, pz: pyr.z })
  }

  await still(page, { sun: true })
  await page.waitForFunction(() => {
    const e = globalThis.engine
    return e?.world?.stats?.wanted === 0 && e?.world?.stats?.stale === 0
  }, null, { timeout: 60_000, polling: 200 }).catch(() => null)
  await page.evaluate(() => new Promise((r) => {
    let k = 24
    const tick = () => (--k <= 0 ? r() : requestAnimationFrame(tick))
    requestAnimationFrame(tick)
  }))

  const captureMetrics = async (hour) => {
    await page.evaluate(async (h) => {
      const e = globalThis.engine
      e.fog = 0
      e.rain = 0
      e.hour = h
      e.froxelFog?.reset()
      await new Promise((r) => {
        let k = 20
        const tick = () => (--k <= 0 ? r() : requestAnimationFrame(tick))
        requestAnimationFrame(tick)
      })
    }, hour)
    await still(page, { sun: true })
    await page.waitForTimeout(250)
    const state = await page.evaluate(() => ({
      froxelActive: globalThis.engine.froxelFog?.active ?? false,
      skyLutActive: globalThis.engine.skyLut?.active ?? false,
    }))
    const buf = await shotBuffer(page)
    const { w, h: imgH, data } = decodePng(buf)
    const lumaAt = (x, y) => {
      const i = (y * w + x) * 4
      return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
    }
    // (A black picture passes every bound below: the browser did not get the drawn frame.)
    let lit = 0
    for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 24) lit++
    if (lit < 0.2 * w * imgH) throw new Error(`the picture at ${hour} is black: ${lit} of ${w * imgH} pixels are lit`)
    // Downhill Columbus Ave asphalt patch (center-bottom, below cars/trees/signs)
    let r255Asphalt = 0, asphaltCount = 0
    let sumR = 0, sumG = 0, sumB = 0
    for (let y = Math.floor(imgH * 0.80); y < Math.floor(imgH * 0.96); y++) {
      for (let x = Math.floor(w * 0.38); x < Math.floor(w * 0.58); x++) {
        const i = (y * w + x) * 4
        asphaltCount++
        if (data[i] === 255) r255Asphalt++
        sumR += data[i]; sumG += data[i + 1]; sumB += data[i + 2]
      }
    }
    // Skyline & downtown rooftops immediately right of Transamerica Pyramid
    let gradSum = 0, gradCount = 0
    for (let y = Math.floor(imgH * 0.12); y < Math.floor(imgH * 0.45); y++) {
      for (let x = Math.floor(w * 0.50); x < Math.floor(w * 0.85); x++) {
        const l0 = lumaAt(x, y)
        gradSum += Math.abs(lumaAt(x + 1, y) - l0) + Math.abs(lumaAt(x, y + 1) - l0)
        gradCount++
      }
    }
    return {
      ...state,
      r255Asphalt,
      asphaltCount,
      skylineGrad: gradSum / gradCount,
      streetRGB: [sumR / asphaltCount, sumG / asphaltCount, sumB / asphaltCount],
    }
  }

  const m0705 = await captureMetrics(7.05)
  console.log(`  07:05 sunrise: r255Asphalt=${m0705.r255Asphalt}/${m0705.asphaltCount}, skylineGrad=${m0705.skylineGrad.toFixed(2)}, froxelActive=${m0705.froxelActive}`)
  check(m0705.r255Asphalt === 0, `07:05 sunrise downhill asphalt has zero specular clipping (R=255 count=${m0705.r255Asphalt})`)
  check(m0705.skylineGrad >= 2.55, `07:05 sunrise skyline right of Transamerica Pyramid stays crisply separated (grad=${m0705.skylineGrad.toFixed(2)} >= 2.55)`)

  const m1770 = await captureMetrics(17.7)
  const br1770 = m1770.streetRGB[2] / Math.max(m1770.streetRGB[0], 1)
  console.log(`  17:70 sunset: streetRGB=[${m1770.streetRGB.map((v) => v.toFixed(1)).join(', ')}], B/R=${br1770.toFixed(3)}, froxelActive=${m1770.froxelActive}`)
  check(br1770 <= 1.05, `17.7 sunset shaded street stays warm-neutral without lavender/cobalt drift (B/R=${br1770.toFixed(3)} <= 1.05)`)

  const m1250 = await captureMetrics(12.5)
  console.log(`  12:50 midday: r255Asphalt=${m1250.r255Asphalt}/${m1250.asphaltCount}, skylineGrad=${m1250.skylineGrad.toFixed(2)}, froxelActive=${m1250.froxelActive}`)
  check(!m1250.froxelActive, `12.5 midday skips clear-day froxel haze (froxelActive=${m1250.froxelActive})`)
  check(m1250.r255Asphalt === 0, `12.5 midday downhill asphalt has zero clipping (R=255 count=${m1250.r255Asphalt})`)
} catch (e) {
  failures.push(String(e?.stack ?? e).slice(0, 600))
} finally {
  await browser.close()
  site.server?.closeAllConnections?.()
  site.server?.close?.()
  back()
}

if (failures.length) {
  console.error(`golden-hour-skyline FAILED:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('golden-hour-skyline: ok')
process.exit(0)
