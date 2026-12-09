// Main-loop lighting and temporal-reset regressions (#407):
//   1. Dynamic-resolution scale steps (`engine.scale = ...`) must not reset GI's world-space clipmap
//      or ReSTIR's temporal reservoirs (both reproject via `prevRenderInfo`).
//   2. Froxel fog's ambient sky/ground must transition smoothly through dawn without a ~17x snap
//      at `day = 0.03` (4*PI unit mismatch + hard threshold).
//   3. Direct sunlight passed to the march must fade to ~0 as `rawSun.y` drops below 0.06 so the
//      held `y >= 0.06` lighting direction never lights the scene once the sky's sun has set.
//
//   node engine/test/main-lighting.mjs [--frames engine/test/out/main-lighting --tag before]
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { GLOBALS_LIGHT_SUN_F32 } from '../page/march.ts'
import { arg, realmShot, start, still } from './kit.mjs'

const framesDir = arg('frames', null)
const framesTag = arg('tag', 'shot')
const { url, page: open, check, failures, finish } = await start()

const luma = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]

try {
  const page = await open({ size: [1280, 720], dpr: 1 })
  await page.addInitScript(() => {
    // Capture the exact GPU uniform writes from main.ts / march.ts / froxel-fog.ts without
    // adding test-only hooks to engine/page.
    const labels = new WeakMap()
    const cap = { globals: null, shadeExtra: null, froxel: null, crumbs: null, froxelWrites: 0, globalsWrites: 0 }
    globalThis.__gpuCap = cap
    const origCreate = GPUDevice.prototype.createBuffer
    GPUDevice.prototype.createBuffer = function (desc) {
      const buf = origCreate.call(this, desc)
      if (desc?.label) labels.set(buf, desc.label)
      return buf
    }
    const origWrite = GPUQueue.prototype.writeBuffer
    GPUQueue.prototype.writeBuffer = function (buffer, bufferOffset, data, dataOffset, size) {
      const lbl = labels.get(buffer)
      const isGlobals = bufferOffset === 0 && globalThis.engine?.march?.globals === buffer
      if (isGlobals || lbl === 'march-shade-extra' || lbl === 'froxel-inject-u' || lbl === 'crumbs uniforms') {
        const isAb = data instanceof ArrayBuffer
        const ab = isAb ? data : data.buffer
        const elem = isAb ? 1 : (data.BYTES_PER_ELEMENT || 1)
        const baseOff = isAb ? 0 : data.byteOffset
        const byteOff = baseOff + (dataOffset ?? 0) * elem
        const byteLen = size !== undefined ? size * elem : (data.byteLength - (dataOffset ?? 0) * elem)
        const copy = new Float32Array(ab.slice(byteOff, byteOff + byteLen))
        if (isGlobals) { cap.globals = copy; cap.globalsWrites++ }
        else if (lbl === 'march-shade-extra') cap.shadeExtra = copy
        else if (lbl === 'froxel-inject-u') { cap.froxel = copy; cap.froxelWrites++ }
        else if (lbl === 'crumbs uniforms') cap.crumbs = copy
      }
      return origWrite.call(this, buffer, bufferOffset, data, dataOffset, size)
    }
  })

  await page.goto(`${url}/city?fly=0&fire=0&people=0&sound=0&music=0&gi=1&restir=1&scale=0.85`)
  await page.waitForFunction(() => globalThis.engine, null, { timeout: 90_000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #minimap { display: none }' })

  // Place the camera along a street looking west-southwest so buildings, shadows, street lamps,
  // and the western sunset horizon glow are all in frame.
  await page.evaluate(() => {
    const e = globalThis.engine
    const g = e.ground(70, 407)
    Object.assign(e.pose, { x: 70, y: g + 16, z: 407, yaw: -1.05, pitch: -0.08 })
  })
  await still(page, { sun: true })

  const waitFrames = (n = 3) => page.evaluate((count) => new Promise((resolve) => {
    let left = count
    const tick = () => { if (--left <= 0) resolve(); else requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  }), n)

  // ── 1. S2 C13: dynamic-resolution scale steps must not reset GI or ReSTIR ──────────────
  // Place a glowing lamp (material 15) ahead of the camera so /city has an active local light
  // for ReSTIR-DI at night, then let the edit settle before stepping render scale.
  await page.evaluate(() => {
    const e = globalThis.engine
    e.fog = 0
    e.hour = 22
    e.gi.enabled = true
    e.restir.enabled = true
    e.scale = 0.85
    const lx = Math.round(e.pose.x * 10 - 80)
    const lz = Math.round(e.pose.z * 10 - 60)
    const ly = Math.round(e.ground(lx / 10, lz / 10) * 10 + 30)
    e.set([lx, ly, lz], 3, 15)
  })
  await still(page, { sun: true })
  await page.waitForFunction(() => {
    const e = globalThis.engine
    return e.gi.active && e.restir.active && e.restir.lights > 0
  }, null, { timeout: 30_000 })
  await waitFrames(10)

  const scaleSteps = [0.7, 0.55, 0.75, 0.85]
  const resetRun = await page.evaluate(async (steps) => {
    const e = globalThis.engine
    const wait = (n) => new Promise((r) => { let k = n; const f = () => (--k <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f) })
    const before = { gi: e.gi.resets, restir: e.restir.resets, lights: e.restir.lights }
    const trace = []
    for (const s of steps) {
      e.scale = s
      await wait(4)
      trace.push({ scale: s, gi: e.gi.resets, restir: e.restir.resets, giActive: e.gi.active, restirActive: e.restir.active })
    }
    return { before, after: { gi: e.gi.resets, restir: e.restir.resets }, trace }
  }, scaleSteps)

  const giDelta = resetRun.after.gi - resetRun.before.gi
  const restirDelta = resetRun.after.restir - resetRun.before.restir
  console.log(`  scale steps ${scaleSteps.join(' -> ')}: gi.resets +${giDelta} (${resetRun.before.gi} -> ${resetRun.after.gi}), restir.resets +${restirDelta} (${resetRun.before.restir} -> ${resetRun.after.restir}), restir.lights=${resetRun.before.lights}`)
  check(resetRun.trace.every((t) => t.giActive && t.restirActive), 'GI and ReSTIR stay active across every render-scale step')
  check(giDelta === 0, `render-scale steps cause 0 GI resets (got +${giDelta} across ${scaleSteps.length} steps)`)
  check(restirDelta === 0, `render-scale steps cause 0 ReSTIR resets (got +${restirDelta} across ${scaleSteps.length} steps)`)

  // ── 2. S2 C06: froxel fog ambient must transition smoothly across dawn ─────────────────
  await page.evaluate(() => {
    const e = globalThis.engine
    e.scale = 0.75
    e.fog = 0.9
    e.hour = 5.4
  })
  await page.waitForFunction(() => globalThis.engine.froxelFog.active && globalThis.__gpuCap.froxel !== null, null, { timeout: 30_000 })
  await waitFrames(3)

  const dawnHours = []
  for (let h = 5.4; h <= 6.5001; h += 0.02) dawnHours.push(Math.round(h * 100) / 100)

  const dawnSamples = await page.evaluate(async (hours) => {
    const e = globalThis.engine
    const wait = (n) => new Promise((r) => { let k = n; const f = () => (--k <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f) })
    const out = []
    for (const h of hours) {
      e.hour = h
      await wait(2)
      const f = globalThis.__gpuCap.froxel
      out.push({
        hour: h,
        day: e.march.day,
        ambSky: [f[44], f[45], f[46]],
        ambGnd: [f[48], f[49], f[50]],
        sunCol: [f[40], f[41], f[42]],
      })
    }
    return out
  }, dawnHours)

  let maxSkyRatio = 1, maxSkyAt = null
  let maxGndRatio = 1, maxGndAt = null
  for (let i = 1; i < dawnSamples.length; i++) {
    const a = dawnSamples[i - 1], b = dawnSamples[i]
    const la = luma(a.ambSky), lb = luma(b.ambSky)
    const rSky = Math.max(la, lb) / Math.max(Math.min(la, lb), 1e-6)
    if (rSky > maxSkyRatio) { maxSkyRatio = rSky; maxSkyAt = `${a.hour}->${b.hour} (${la.toFixed(4)}->${lb.toFixed(4)}, day ${a.day.toFixed(3)}->${b.day.toFixed(3)})` }
    const ga = luma(a.ambGnd), gb = luma(b.ambGnd)
    const rGnd = Math.max(ga, gb) / Math.max(Math.min(ga, gb), 1e-6)
    if (rGnd > maxGndRatio) { maxGndRatio = rGnd; maxGndAt = `${a.hour}->${b.hour} (${ga.toFixed(4)}->${gb.toFixed(4)})` }
  }
  console.log(`  dawn froxel ambient sweep (${dawnHours[0]}..${dawnHours.at(-1)}h, step 0.02h): max sky ratio x${maxSkyRatio.toFixed(2)} at ${maxSkyAt}; max ground ratio x${maxGndRatio.toFixed(2)} at ${maxGndAt}`)
  check(maxSkyRatio < 1.5, `froxel fog ambientSky transitions smoothly through dawn (max adjacent ratio x${maxSkyRatio.toFixed(2)} < 1.5 at ${maxSkyAt})`)
  check(maxGndRatio < 1.5, `froxel fog ambientGround transitions smoothly through dawn (max adjacent ratio x${maxGndRatio.toFixed(2)} < 1.5 at ${maxGndAt})`)

  if (framesDir) {
    mkdirSync(framesDir, { recursive: true })
    for (const [label, h] of [['dawn-fog-565', 5.65], ['dawn-fog-568', 5.68]]) {
      await page.evaluate((hour) => {
        const e = globalThis.engine
        e.fog = 0.9
        e.hour = hour
        e.froxelFog.reset()
      }, h)
      await waitFrames(12)
      const outPath = join(framesDir, `${label}-${framesTag}.png`)
      await realmShot(page, outPath)
      console.log(`  wrote ${outPath}`)
    }
  }

  // ── 3. S2 C31: direct sunlight fades to ~0 as rawSun.y drops to <= 0 ───────────────────
  await page.evaluate(() => {
    const e = globalThis.engine
    e.fog = 0
    e.hour = 17.5
  })
  await waitFrames(3)

  const sunsetHours = [17.5, 17.7, 17.85, 17.95, 18.0, 18.05, 18.1, 18.2, 18.4, 18.43, 18.46, 18.5, 18.55, 18.6, 18.65, 18.7, 18.75, 18.8, 19.0]
  const sunsetSamples = await page.evaluate(async ({ hours, lightSunOffset }) => {
    const e = globalThis.engine
    const wait = (n) => new Promise((r) => { let k = n; const f = () => (--k <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f) })
    const out = []
    for (const h of hours) {
      e.hour = h
      if (h === 17.5 || h === 18.05) {
        e.debris.burst([e.pose.x * 10 - 20, e.pose.y * 10, e.pose.z * 10 - 20], 2, 4, [0.5, 0.5, 0.5], 0.5)
      }
      await wait(2)
      const g = globalThis.__gpuCap.globals
      const se = globalThis.__gpuCap.shadeExtra
      const cr = globalThis.__gpuCap.crumbs
      out.push({
        hour: h,
        day: g[26],
        low: g[27],
        sun: [g[16], g[17], g[18]],
        rawSun: [se[32], se[33], se[34]], // ShadeExtra.skySunDir.xyz
        lightSun: [g[lightSunOffset], g[lightSunOffset + 1], g[lightSunOffset + 2], g[lightSunOffset + 3]],
        moonDisc: e.march.moon.disc,
        moonVis: se[27], // ShadeExtra.gtaoInfo.w
        crumbsDirect: cr ? cr[11] : null,
      })
    }
    return out
  }, { hours: sunsetHours, lightSunOffset: GLOBALS_LIGHT_SUN_F32 })

  for (const s of sunsetSamples) {
    console.log(`  h=${s.hour.toFixed(2)}: rawSun.y=${s.rawSun[1].toFixed(4)}, sun.y=${s.sun[1].toFixed(4)}, day=${s.day.toFixed(3)}, lightSun.rgb=[${s.lightSun.slice(0, 3).map((v) => v.toFixed(3)).join(', ')}] (luma=${luma(s.lightSun).toFixed(4)}), a=${s.lightSun[3].toFixed(3)}, moonVis=${s.moonVis.toFixed(3)}`)
  }

  const highSun = sunsetSamples.find((s) => s.hour === 17.5)
  const atHorizon = sunsetSamples.find((s) => s.hour === 18.0)
  const justBelow = sunsetSamples.find((s) => s.hour === 18.05)
  const nightStart = sunsetSamples.find((s) => s.hour === 18.43)
  const fullNight = sunsetSamples.find((s) => s.hour === 19.0)
  const belowHorizon = sunsetSamples.filter((s) => s.rawSun[1] <= 0.001)
  const maxSunAlphaAtOrBelow = Math.max(...belowHorizon.map((s) => s.lightSun[3]))
  // Direct light coming from the held low-sun direction (sun.y < 0.2, as opposed to the moon at sun.y ~= 0.7) while rawSun.y <= 0:
  const maxHeldSunLuma = Math.max(0, ...belowHorizon
    .filter((s) => s.sun[1] < 0.2)
    .map((s) => luma(s.lightSun)))
  const horizonLuma = luma(atHorizon.lightSun)

  check(luma(highSun.lightSun) > 0.25 && highSun.day > 0.9, `at 17.5h (rawSun.y=${highSun.rawSun[1].toFixed(3)}) direct sunlight is active (luma=${luma(highSun.lightSun).toFixed(3)}, day=${highSun.day.toFixed(3)})`)
  check(maxSunAlphaAtOrBelow <= 0.01, `when rawSun.y <= 0 direct sun factor is ~0 (max lightSun.a=${maxSunAlphaAtOrBelow.toFixed(4)})`)
  // Only the sun's own light goes at sunset: the sky's day (its colours, the stars, exposure, the lamps) keeps its pace
  // through twilight, as on main (ease over rawSun.y -0.1 to 0.1): half of it is left with the sun on the horizon.
  check(atHorizon.day > 0.35, `with the sun on the horizon (h=18.0) the sky is still half day, no stars (day=${atHorizon.day.toFixed(3)}, want > 0.35)`)
  check(horizonLuma < 0.02, `at horizon (h=18.0, rawSun.y=${atHorizon.rawSun[1].toFixed(4)}) march lightSun luma is ~0 (got ${horizonLuma.toFixed(4)})`)
  // The moon's disc is drawn along the march's one light direction, which is the held sun while any day is left:
  // no disc until the day is gone, or a moon hangs where the sun set (Neon review of #514).
  const discInDay = sunsetSamples.filter((s) => s.day > 0 && (s.moonDisc >= 0 || s.moonVis > 0))
  check(discInDay.length === 0, `no moon disc while any day is left (${discInDay.length} twilight samples drew one${discInDay.length ? ': h=' + discInDay.map((s) => s.hour).join(',') : ''})`)
  let maxMoonStep = 0
  for (let i = 1; i < sunsetSamples.length; i++) {
    maxMoonStep = Math.max(maxMoonStep, Math.abs(sunsetSamples[i].moonVis - sunsetSamples[i - 1].moonVis))
  }
  check(nightStart.moonVis < 0.05 && fullNight.moonVis >= 0.99 && maxMoonStep < 0.35, `moon disc/glint fade smoothly after day hits 0 (h=18.43 moonVis=${nightStart.moonVis.toFixed(3)}, h=19.0 moonVis=${fullNight.moonVis.toFixed(3)}, max step=${maxMoonStep.toFixed(3)})`)
  check(highSun.crumbsDirect !== null && highSun.crumbsDirect > 0.9 && justBelow.crumbsDirect !== null && justBelow.crumbsDirect <= 0.01, `crumbs direct sun fades to 0 after sunset (h=17.5 direct=${highSun.crumbsDirect}, h=18.05 direct=${justBelow.crumbsDirect})`)
  check(maxHeldSunLuma < 0.02, `held sun direction casts no direct light once rawSun.y <= 0 (max luma from held direction=${maxHeldSunLuma.toFixed(4)})`)

  // ── 4. #810: clear golden-hour froxel sky fill stays cool-neutral slate (no lavender/cobalt blue spike) ──
  const goldenCheck = await page.evaluate(async () => {
    const e = globalThis.engine
    const wait = (n) => new Promise((r) => { let k = n; const f = () => (--k <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f) })
    e.fog = 0; e.rain = 0; e.cloud = 0; e.hour = 17.7
    await wait(6)
    const fr = globalThis.__gpuCap.froxel
    const ambSky = fr ? [fr[44], fr[45], fr[46]] : null
    return { ambSky, froxelWrites: globalThis.__gpuCap.froxelWrites }
  })
  if (goldenCheck.ambSky && goldenCheck.ambSky[0] > 1e-4) {
    const brRatio = goldenCheck.ambSky[2] / goldenCheck.ambSky[0]
    console.log(`  golden-hour clear froxel ambSky=[${goldenCheck.ambSky.map((v) => v.toFixed(3)).join(', ')}] (B/R=${brRatio.toFixed(3)})`)
    check(brRatio <= 1.05, `golden-hour clear froxel sky fill stays warm-neutral without blue distance cast (B/R=${brRatio.toFixed(3)} <= 1.05)`)
  }

  if (framesDir) {
    mkdirSync(framesDir, { recursive: true })
    await page.evaluate(() => {
      const e = globalThis.engine
      e.fog = 0
      e.hour = 18.08
    })
    await still(page, { sun: true })
    await waitFrames(8)
    const outPath = join(framesDir, `sunset-${framesTag}.png`)
    await realmShot(page, outPath)
    console.log(`  wrote ${outPath}`)
  }
} catch (e) {
  failures.push(String(e?.stack ?? e).slice(0, 600))
}
await finish('main-lighting')
