// Look & budget gate for instanced architectural fittings (#2647, Slice B7).
// Verifies `?fittings` is ON by default on SF (`> 0` drawn fittings on Clay St), desktop & phone
// draw / triangle / GPU buffer caps, zero WebGPU errors, zero `latePipelineCompiles`, wet-vs-dry
// rain darkening/sheen on awnings & ironwork (dry undersides), and night unlit-sign readability
// (`>= 0.22` floor + street-lamp irradiance, never glowing). Saves full-size A/B comparison PNGs
// (`?fittings=0` vs default ON, day dry, wet dusk, close-up) to `--out <dir>`.
//
//   node test/fittings-look.mjs --cpu          pure-JS metric, finish & budget self-tests; no browser, no GPU
//   node test/fittings-look.mjs [--dist dist-sf [--built | --code <engine folder>]] [--out <dir>] [--size 1280x720]
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FITTING_BUDGETS, SORT } from '../page/fittings.ts'
import { FITTINGS_FINISH, fittingWetCover } from '../page/fittings-view.ts'
import { ROUTES } from './play-route.mjs'

/** Hard GPU + budget + look thresholds enforced by the B7 gate (#2647). */
export const FITTINGS_LOOK_LIMITS = Object.freeze({
  desktop: Object.freeze({
    maxDraws: FITTING_BUDGETS.desktop.draws,         // <= 12 draws
    maxTriangles: FITTING_BUDGETS.desktop.triangles, // <= 120k tris
    maxGpuBytes: FITTING_BUDGETS.desktop.bytes,      // <= 1 MB GPU
  }),
  phone: Object.freeze({
    maxDraws: FITTING_BUDGETS.phone.draws,           // <= 8 draws
    maxTriangles: FITTING_BUDGETS.phone.triangles,   // <= 20k tris
    maxGpuBytes: FITTING_BUDGETS.phone.bytes,        // <= 0.35 MB GPU
  }),
  minWetDryStreetDelta: 1.5,
  minFittingPixels: 120,
  minUnlitSignFloorRatio: 0.21,
  maxUnlitSignGlowRatio: 0.40,
  maxAwningWetRatio: 0.78,
  minAwningWetRatio: 0.45,
  maxUndersideWetRelDiff: 0.03,
  minIronWetRetention: 0.95,
  minLampLiftRatio: 1.30,
})

const CLAY_START = ROUTES.clay.line[0]
const CLAY_NEXT = ROUTES.clay.line[1]
const CLAY_DX = CLAY_NEXT[0] - CLAY_START[0]
const CLAY_DZ = CLAY_NEXT[1] - CLAY_START[1]
const CLAY_LEN = Math.hypot(CLAY_DX, CLAY_DZ)
const CLAY_DIR_X = CLAY_DX / CLAY_LEN
const CLAY_DIR_Z = CLAY_DZ / CLAY_LEN
const CLAY_YAW = Math.atan2(CLAY_DX, -CLAY_DZ)
const CLAY_YAW_DEG = Math.round((CLAY_YAW * 1800) / Math.PI) / 10

/** Parses `WxH` viewport dimensions with sensible defaults. */
export function parseSize(raw, fallback = [1280, 720]) {
  if (!raw) return fallback
  const m = /^(\d+)x(\d+)$/i.exec(String(raw).trim())
  if (!m) throw new RangeError(`invalid --size ${raw} (expected WxH)`)
  const w = Number(m[1]), h = Number(m[2])
  if (w < 320 || h < 240) throw new RangeError(`--size ${raw} too small`)
  return [w, h]
}

/** Projects a 10 cm world-cell point onto screen pixel coordinates using `engine.view()`. */
export function projectPoint(wx, wy, wz, view, width, height) {
  const dx = wx - view.eye[0], dy = wy - view.eye[1], dz = wz - view.eye[2]
  const depth = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
  if (!(depth > 1)) return null
  const aspect = width / Math.max(1, height)
  const ndcX = (dx * view.right[0] + dy * view.right[1] + dz * view.right[2]) / (depth * view.tanHalf * aspect)
  const ndcY = (dx * view.up[0] + dy * view.up[1] + dz * view.up[2]) / (depth * view.tanHalf)
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    depth,
  }
}

/** Projects a packed fitting's 3D bounding box to a clamped 2D pixel rect, or null if off-screen / tiny. */
export function projectFittingRect(fit, view, width, height, padPx = 4) {
  const s = Math.sin(fit.yaw), c = Math.cos(fit.yaw)
  const hw = Math.max(fit.width * 0.5, 4)
  const hh = Math.max(fit.height, 6)
  const out = Math.max(fit.out, 4)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, minD = Infinity, hits = 0
  for (const sx of [-hw, hw]) {
    for (const sy of [-hh, 1]) {
      for (const sz of [0, out]) {
        const wx = fit.x + c * sx + s * sz
        const wy = fit.y + sy
        const wz = fit.z - s * sx + c * sz
        const p = projectPoint(wx, wy, wz, view, width, height)
        if (!p) continue
        hits++
        if (p.x < minX) minX = p.x
        if (p.y < minY) minY = p.y
        if (p.x > maxX) maxX = p.x
        if (p.y > maxY) maxY = p.y
        if (p.depth < minD) minD = p.depth
      }
    }
  }
  if (hits < 4) return null
  const x0 = Math.max(0, Math.floor(minX - padPx))
  const y0 = Math.max(0, Math.floor(minY - padPx))
  const x1 = Math.min(width, Math.ceil(maxX + padPx))
  const y1 = Math.min(height, Math.ceil(maxY + padPx))
  if (x1 - x0 < 12 || y1 - y0 < 12) return null
  return { x0, y0, x1, y1, depth: minD, sort: fit.sort, sortName: fit.sortName }
}

function buildRoiMask(w, h, rects) {
  const mask = new Uint8Array(w * h)
  for (const r of rects) {
    const x0 = Math.max(0, Math.min(w, Math.floor(r.x0)))
    const x1 = Math.max(0, Math.min(w, Math.ceil(r.x1)))
    const y0 = Math.max(0, Math.min(h, Math.floor(r.y0)))
    const y1 = Math.max(0, Math.min(h, Math.ceil(r.y1)))
    for (let y = y0; y < y1; y++) mask.fill(1, y * w + x0, y * w + x1)
  }
  return mask
}

/** Measures mean RGB & luminance change across fitting ROI pixels between dry (`rain=0`) and wet (`rain=0.85`). */
export function measureWetDryFitting(dryImg, wetImg, rects) {
  const { w, h } = dryImg
  const stepA = Math.round(dryImg.data.length / (w * h))
  const stepB = Math.round(wetImg.data.length / (w * h))
  const roi = buildRoiMask(w, h, rects)
  let pixels = 0, sumRgbDiff = 0, sumDryLum = 0, sumWetLum = 0, changed = 0
  for (let i = 0; i < w * h; i++) {
    if (!roi[i]) continue
    const oa = i * stepA, ob = i * stepB
    const ra = dryImg.data[oa], ga = dryImg.data[oa + 1], ba = dryImg.data[oa + 2]
    const rb = wetImg.data[ob], gb = wetImg.data[ob + 1], bb = wetImg.data[ob + 2]
    // Exclude bright sky pixels so we measure wall/fitting surfaces.
    if (Math.min(ra, ga, ba) > 235 && Math.min(rb, gb, bb) > 235) continue
    const diff = (Math.abs(rb - ra) + Math.abs(gb - ga) + Math.abs(bb - ba)) / 3
    sumRgbDiff += diff
    sumDryLum += 0.2126 * ra + 0.7152 * ga + 0.0722 * ba
    sumWetLum += 0.2126 * rb + 0.7152 * gb + 0.0722 * bb
    if (diff >= 3) changed++
    pixels++
  }
  return {
    pixels,
    meanAbsRgbDelta: pixels > 0 ? sumRgbDiff / pixels : 0,
    dryLum: pixels > 0 ? sumDryLum / pixels : 0,
    wetLum: pixels > 0 ? sumWetLum / pixels : 0,
    changedShare: pixels > 0 ? changed / pixels : 0,
  }
}

/** Evaluates linear HDR GPU readbacks for awning wetness, ironwork sheen, and night unlit-sign readability. */
export function evaluateMaterialProbe(probe) {
  const errs = []
  if (!probe) return ['GPU material probe did not run']
  const {
    awningTopDry, awningTopWet, awningUnderDry, awningUnderWet,
    ironDry, ironWet,
    enamelDiffuseDry, enamelDiffuseWet, enamelGrazingDry, enamelGrazingWet,
    unlitNight, unlitNightLamp, litNight, signAlbedoLum,
  } = probe

  if (!(awningTopDry > 0.02)) errs.push(`awning top dry too dark (${awningTopDry})`)
  const awningRatio = awningTopWet / Math.max(awningTopDry, 1e-6)
  if (!(awningRatio <= FITTINGS_LOOK_LIMITS.maxAwningWetRatio && awningRatio >= FITTINGS_LOOK_LIMITS.minAwningWetRatio)) {
    errs.push(`awning wet/dry top ratio ${awningRatio.toFixed(3)} outside [${FITTINGS_LOOK_LIMITS.minAwningWetRatio}, ${FITTINGS_LOOK_LIMITS.maxAwningWetRatio}]`)
  }
  const underRelDiff = Math.abs(awningUnderWet - awningUnderDry) / Math.max(awningUnderDry, 1e-4)
  if (underRelDiff > FITTINGS_LOOK_LIMITS.maxUndersideWetRelDiff) {
    errs.push(`awning underside must stay dry under rain (relDiff ${(underRelDiff * 100).toFixed(2)}%)`)
  }

  if (!(ironDry > 0.005)) errs.push(`ironwork dry too dark (${ironDry})`)
  if (ironWet < ironDry * FITTINGS_LOOK_LIMITS.minIronWetRetention) {
    errs.push(`painted ironwork darkened porously under rain (${ironDry.toFixed(4)} -> ${ironWet.toFixed(4)})`)
  }
  if (!(ironWet > ironDry * 1.03)) {
    errs.push(`wet painted ironwork lacks crisp specular glint (${ironDry.toFixed(4)} -> ${ironWet.toFixed(4)})`)
  }

  if (!(enamelDiffuseDry > 0.02)) errs.push(`enamel diffuse dry too dark (${enamelDiffuseDry})`)
  const enamelDiffRatio = enamelDiffuseWet / Math.max(enamelDiffuseDry, 1e-6)
  if (enamelDiffRatio < 0.95 || enamelDiffRatio > 1.15) {
    errs.push(`wet enamel off-specular albedo shifted (${enamelDiffuseDry.toFixed(4)} -> ${enamelDiffuseWet.toFixed(4)}, ratio ${enamelDiffRatio.toFixed(3)})`)
  }
  if (!(enamelGrazingDry > 0.01)) errs.push(`enamel grazing dry too dark (${enamelGrazingDry})`)
  if (!(enamelGrazingWet > enamelGrazingDry * 1.02)) {
    errs.push(`wet enamel sign lacks grazing sky sheen (${enamelGrazingDry.toFixed(4)} -> ${enamelGrazingWet.toFixed(4)})`)
  }

  const unlitRatio = unlitNight / Math.max(signAlbedoLum, 1e-6)
  if (unlitRatio < FITTINGS_LOOK_LIMITS.minUnlitSignFloorRatio) {
    errs.push(`night unlit sign crushed below 0.22 floor (ratio ${unlitRatio.toFixed(3)} < ${FITTINGS_LOOK_LIMITS.minUnlitSignFloorRatio})`)
  }
  if (unlitRatio > FITTINGS_LOOK_LIMITS.maxUnlitSignGlowRatio) {
    errs.push(`night unlit sign glows too bright (ratio ${unlitRatio.toFixed(3)} > ${FITTINGS_LOOK_LIMITS.maxUnlitSignGlowRatio})`)
  }
  if (!(litNight > unlitNight * 2.0)) {
    errs.push(`lit sign (${litNight.toFixed(4)}) not clearly brighter than unlit sign (${unlitNight.toFixed(4)})`)
  }
  if (!(unlitNightLamp >= unlitNight * FITTINGS_LOOK_LIMITS.minLampLiftRatio)) {
    errs.push(`local street lamp failed to lift night unlit sign (${unlitNight.toFixed(4)} -> ${unlitNightLamp.toFixed(4)})`)
  }
  return errs
}

/** Validates desktop or phone fitting budgets against B7 caps, returning a list of violation strings. */
export function evaluateFittingBudgets(tier, snap) {
  const lim = FITTINGS_LOOK_LIMITS[tier]
  const errs = []
  if (!snap?.enabled) errs.push(`${tier}: fittings must be enabled by default`)
  if (!snap?.view || !snap?.store) {
    errs.push(`${tier}: fittings view/store not initialized`)
    return errs
  }
  const { view } = snap
  if (view.tier !== tier) errs.push(`${tier}: expected view.tier=${tier}, got ${view.tier}`)
  if (!(view.fittings > 0 && view.instances > 0)) errs.push(`${tier}: expected > 0 drawn fittings, got ${view.fittings} fittings / ${view.instances} instances`)
  if (view.draws > lim.maxDraws) errs.push(`${tier}: draws ${view.draws} > ${lim.maxDraws}`)
  if (view.triangles > lim.maxTriangles) errs.push(`${tier}: triangles ${view.triangles} > ${lim.maxTriangles}`)
  if (view.bufferBytes > lim.maxGpuBytes) errs.push(`${tier}: GPU buffer bytes ${view.bufferBytes} > ${lim.maxGpuBytes}`)
  return errs
}

/** Picks the best close-up pose facing a nearby fire escape, awning, or railing along Clay St. */
export function chooseCloseUpPose(fittings, groundM) {
  const priority = new Map([[SORT.FireEscape, 0], [SORT.Awning, 1], [SORT.Railing, 2], [SORT.Fascia, 3], [SORT.Blade, 3], [SORT.Bracket, 4]])
  const scored = fittings
    .filter((f) => f.dist >= 30 && f.dist <= 650)
    .map((f) => {
      const fx = f.x / 10, fz = f.z / 10
      const awayX = Math.sin(f.yaw), awayZ = Math.cos(f.yaw)
      // Stand 9 m out from the facade along its outward wall normal, slightly offset along the street.
      const stand = f.sort === SORT.FireEscape ? 11.5 : 8.5
      const camX = fx + awayX * stand - awayZ * 2.5
      const camZ = fz + awayZ * stand + awayX * 2.5
      const targetY = (f.y - f.height * 0.45) / 10
      const gy = groundM(camX, camZ)
      const camY = gy + 1.8
      const dx = fx - camX, dy = targetY - camY, dz = fz - camZ
      const horiz = Math.max(1, Math.hypot(dx, dz))
      const yaw = Math.atan2(dx, -dz)
      const pitch = Math.max(-0.25, Math.min(0.45, Math.atan2(dy, horiz)))
      return {
        fitting: f,
        score: (priority.get(f.sort) ?? 5) * 1000 + Math.abs(f.dist - 160),
        pose: { x: camX, y: camY, z: camZ, yaw, pitch },
      }
    })
    .sort((a, b) => a.score - b.score)
  return scored[0] ?? null
}

function runCpuSelfTest() {
  // 1. Finish matrix & wetness invariants (Plaster & Chrome 5-tier alignment)
  assert.equal(FITTINGS_FINISH.awning.dryRough, 0.86)
  assert.equal(FITTINGS_FINISH.awning.wetRough, 0.45)
  assert.equal(FITTINGS_FINISH.awning.wetDarken, 0.62)
  assert.equal(FITTINGS_FINISH.enamel.dryRough, 0.32)
  assert.equal(FITTINGS_FINISH.enamel.wetRough, 0.12)
  assert.equal(FITTINGS_FINISH.enamel.wetDarken, 1.0)
  assert.equal(FITTINGS_FINISH.ironwork.dryRough, 0.52)
  assert.equal(FITTINGS_FINISH.ironwork.wetRough, 0.25)
  assert.equal(FITTINGS_FINISH.ironwork.wetDarken, 1.0)
  assert.equal(FITTINGS_FINISH.trim.woodDryRough, 0.62)
  assert.equal(FITTINGS_FINISH.trim.plasterDryRough, 0.78)
  assert.equal(FITTINGS_FINISH.unlitSignAmbientFloor, 0.22)

  assert.equal(fittingWetCover(0, 1, true), 0, 'dry rain produces zero wetness')
  assert.equal(fittingWetCover(0.85, 0.9, true), 1, 'awning top soaks at rain=0.85')
  assert.ok(fittingWetCover(0.85, 0, true) > 0.85, 'awning valance dampens in rain')
  assert.equal(fittingWetCover(0.85, -0.3, true), 0, 'awning underside stays dry')
  assert.equal(fittingWetCover(1.0, -1.0, false), 0, 'ironwork underside stays dry')
  assert.ok(fittingWetCover(0.85, 0, false) > 0.75, 'vertical enamel/ironwork gets wet film')

  // 2. Projection & close-up pose picker
  const view = { eye: [520000, 120, 668900], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.577 }
  const sampleFit = { sort: SORT.FireEscape, sortName: 'FireEscape', x: 520010, y: 150, z: 668760, width: 30, height: 32, out: 11, yaw: 0, dist: 140 }
  const rect = projectFittingRect(sampleFit, view, 1280, 720)
  assert.ok(rect && rect.x1 > rect.x0 && rect.y1 > rect.y0, 'fitting projects to a valid on-screen rect')
  const pick = chooseCloseUpPose([sampleFit], () => 10)
  assert.ok(pick && Number.isFinite(pick.pose.yaw) && Number.isFinite(pick.pose.pitch), 'close-up pose computes finite orientation')

  // 3. Wet-vs-dry street ROI delta
  const w = 80, h = 80
  const dryImg = { w, h, data: new Uint8Array(w * h * 4) }
  const wetImg = { w, h, data: new Uint8Array(w * h * 4) }
  for (let i = 0; i < w * h; i++) {
    dryImg.data.set([120, 118, 114, 255], i * 4)
    wetImg.data.set([108, 108, 112, 255], i * 4)
  }
  const wd = measureWetDryFitting(dryImg, wetImg, [{ x0: 10, y0: 10, x1: 70, y1: 70 }])
  assert.ok(wd.pixels >= FITTINGS_LOOK_LIMITS.minFittingPixels && wd.meanAbsRgbDelta >= FITTINGS_LOOK_LIMITS.minWetDryStreetDelta)

  // 4. Material & night unlit-sign probe validator (passing & failing cases)
  const goodProbe = {
    awningTopDry: 0.42, awningTopWet: 0.26,
    awningUnderDry: 0.14, awningUnderWet: 0.14,
    ironDry: 0.18, ironWet: 0.24,
    enamelDiffuseDry: 0.36, enamelDiffuseWet: 0.36,
    enamelGrazingDry: 0.14, enamelGrazingWet: 0.16,
    unlitNight: 0.112, unlitNightLamp: 0.28, litNight: 0.52, signAlbedoLum: 0.50,
  }
  assert.deepEqual(evaluateMaterialProbe(goodProbe), [])
  const badProbe = {
    ...goodProbe,
    awningUnderWet: 0.08,   // wet underside regression
    ironWet: 0.12,          // porous iron darkening regression
    enamelDiffuseWet: 0.22, // porous enamel darkening regression
    enamelGrazingWet: 0.14, // missing grazing sky sheen
    unlitNight: 0.02,       // crushed black unlit sign regression
    unlitNightLamp: 0.02,   // missing street-lamp irradiance
  }
  assert.ok(evaluateMaterialProbe(badProbe).length >= 6, 'material probe catches underside, iron, enamel albedo/sheen, unlit floor & lamp regressions')

  // 5. Desktop & phone budget validator
  assert.deepEqual(
    evaluateFittingBudgets('desktop', {
      enabled: true,
      store: { fittings: 180, bytes: 140_000 },
      view: { tier: 'desktop', fittings: 180, instances: 240, draws: 6, triangles: 48_000, bufferBytes: 310_000 },
    }),
    [],
  )
  assert.deepEqual(
    evaluateFittingBudgets('phone', {
      enabled: true,
      store: { fittings: 64, bytes: 42_000 },
      view: { tier: 'phone', fittings: 64, instances: 80, draws: 5, triangles: 12_400, bufferBytes: 220_000 },
    }),
    [],
  )
  const phoneOver = evaluateFittingBudgets('phone', {
    enabled: true,
    store: { fittings: 90, bytes: 60_000 },
    view: { tier: 'phone', fittings: 90, instances: 120, draws: 10, triangles: 24_000, bufferBytes: 420_000 },
  })
  assert.equal(phoneOver.length, 3, 'phone budget validator catches draws, triangles, and GPU byte overruns')

  console.log(
    `fittings-look (--cpu): ok (awning ${FITTINGS_FINISH.awning.dryRough}->${FITTINGS_FINISH.awning.wetRough} x${FITTINGS_FINISH.awning.wetDarken}, ` +
    `enamel ${FITTINGS_FINISH.enamel.dryRough}->${FITTINGS_FINISH.enamel.wetRough}, iron ${FITTINGS_FINISH.ironwork.dryRough}->${FITTINGS_FINISH.ironwork.wetRough}, ` +
    `unlit floor ${FITTINGS_FINISH.unlitSignAmbientFloor}, wet/dry delta ${wd.meanAbsRgbDelta.toFixed(1)})`,
  )
}

async function runGpuGate() {
  const { arg, CHROME, has, here, IGPU, launchChrome, shotBuffer, turn } = await import('./kit.mjs')
  const { mirrorPage } = await import('./lib/mirror.mjs')
  const { decodePng } = await import('./sf-towers.mjs')

  const given = arg('dist', process.env.ENGINE_SF_DIST ?? 'dist-sf')
  const dist = isAbsolute(given) ? given : resolve(here, given)
  const outDir = arg('out', arg('png', ''))
  const [desktopW, desktopH] = parseSize(arg('size', '1280x720'))

  if (!existsSync(join(dist, 'sf', 'index.html'))) {
    console.error(`nothing was read: ${join(dist, 'sf', 'index.html')} is missing (build SF: node sf/build.mjs --fast --out <dir>, and pass --dist <dir>)`)
    process.exit(1)
  }
  if (outDir) mkdirSync(outDir, { recursive: true })

  const failures = []
  const check = (ok, what) => {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
    if (!ok) failures.push(what)
  }

  const back = await turn()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
  const browser = await launchChrome({ ...CHROME })
  const isBuilt = has('built')
  const site = isBuilt
    ? await (await import('../player/serve.mjs')).plain(dist, '127.0.0.1')
    : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))

  const baseQuery = `at=${CLAY_START[0]},120,${CLAY_START[1]}&look=${CLAY_YAW_DEG},0&walk=1&first=0&arrival=0&intro=0&hour=13.5&rain=0&cars=0&people=0&scale=1`

  const openSession = async ({ query, viewport, isMobile = false, setup = 'ultra', expectFittings = true }) => {
    const context = await browser.newContext({
      viewport,
      isMobile,
      hasTouch: isMobile,
      bypassCSP: true,
    })
    if (!IGPU) await mirrorPage(context)
    await context.addInitScript((resolutionSetup) => {
      localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: resolutionSetup, autoDetect: false }))
      globalThis.__fittingsGpuErrors = []
      const adapterProto = globalThis.GPUAdapter?.prototype
      if (adapterProto?.requestDevice && !adapterProto.__fittingsWrapped) {
        const orig = adapterProto.requestDevice
        adapterProto.__fittingsWrapped = true
        adapterProto.requestDevice = async function (...args) {
          const dev = await orig.apply(this, args)
          dev.addEventListener('uncapturederror', (ev) => {
            globalThis.__fittingsGpuErrors.push(String(ev.error?.message ?? ev.error ?? 'uncaptured WebGPU error'))
          })
          return dev
        }
      }
    }, setup)

    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) pageErrors.push(m.text())
    })

    await page.goto(`${site.url}/sf/index.html?${query}`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 200_000 })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Resume' && b.offsetParent)
      btn?.click()
      const e = globalThis.engine
      e.me?.walk?.(false)
      for (const part of ['hero', 'heroAux', 'pieces', 'wheels', 'under']) e.off.add(part)
    })

    const settle = async (ms = 2000) => {
      await page.waitForFunction(() => {
        const e = globalThis.engine, s = e.world.stats
        return s.wanted === 0 && s.stale === 0 && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0
      }, null, { timeout: 90_000, polling: 250 }).catch(() => {})
      if (expectFittings) {
        await page.waitForFunction(() => (globalThis.engine.fittings?.()?.view?.fittings ?? 0) > 0, null, { timeout: 45_000, polling: 200 }).catch(() => {})
      }
      await page.waitForTimeout(ms)
    }

    const setPose = async (pose, env = null) => {
      await page.evaluate(({ p, eState }) => {
        const e = globalThis.engine
        e.me?.walk?.(false)
        if (eState) {
          if (eState.hour !== undefined) e.hour = eState.hour
          if (eState.rain !== undefined) e.rain = eState.rain
        }
        Object.assign(e.pose, p)
      }, { p: pose, eState: env })
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    }

    const shoot = async (name) => {
      const buf = await shotBuffer(page, { requireCanvas: true })
      if (outDir && name) writeFileSync(join(outDir, `${name}.png`), buf)
      return decodePng(buf)
    }

    const collectErrors = async () => ({
      gpuErrors: await page.evaluate(() => [...(globalThis.__fittingsGpuErrors ?? [])]),
      pageErrors: [...pageErrors],
    })

    return { context, page, settle, setPose, shoot, collectErrors }
  }

  /** Isolated live Dawn GPU linear-HDR readback probe on a fresh device (leaves game pipeline registry untouched). */
  const runGpuMaterialProbe = async (page) => page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return null
    const dev = await adapter.requestDevice()
    try {
      dev.pushErrorScope('validation')
      const [
        { createFittingsView },
        { Fittings, FITTING_STRIDE, SORT },
        { createLocalLights },
        { createSkyShFallback, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, GLOBALS_SKY_GAIN_F32, materials, palette },
        { SunMaps },
      ] = await Promise.all([
        import('/page/fittings-view.js'),
        import('/page/fittings.js'),
        import('/page/lights.js'),
        import('/page/march.js'),
        import('/page/sun.js'),
      ])
      const uniform = (size) => dev.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const skyTex = dev.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      dev.queue.writeTexture({ texture: skyTex }, new Uint16Array([0, 0, 0, 0x3c00]), {}, [1, 1, 1])
      const sun = new SunMaps(dev, 1, [0, 0.7, 0.7])
      const lights = createLocalLights(dev)
      const globals = uniform(GLOBALS_BYTES)
      const shadeExtra = uniform(1024)
      const skySh = createSkyShFallback(dev)
      const world = { globals, shadeExtra, skySh, aerialView: skyTex.createView(), sun, localLights: lights, fineScale: 1 }
      const viewPass = await createFittingsView(dev, 'rgba16float', { tier: 'desktop' })

      const S = 64
      const colour = dev.createTexture({ size: [S, S], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const depth = dev.createTexture({ size: [S, S], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const bytesPerRow = S * 8 // 64 * 8 = 512 (256-byte aligned)
      const readback = dev.createBuffer({ size: bytesPerRow * S, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })

      const f16 = (h) => {
        const sign = (h >>> 15) ? -1 : 1
        const exp = (h >>> 10) & 31
        const frac = h & 1023
        if (exp === 0) return sign * (frac / 1024) * 2 ** -14
        if (exp === 31) return frac ? NaN : sign * Infinity
        return sign * (1 + frac / 1024) * 2 ** (exp - 15)
      }
      const norm = (v) => { const l = Math.hypot(...v) || 1; return [v[0] / l, v[1] / l, v[2] / l] }
      const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
      const lookAt = (eye, target, upHint = [0, 1, 0]) => {
        const forward = norm([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]])
        const right = norm(cross(forward, upHint))
        const up = cross(right, forward)
        return { eye, forward, right, up, tanHalf: 0.45 }
      }
      const makeWire = (rec) => {
        const w = new Int32Array(FITTING_STRIDE)
        const q = rec.size.map((v) => Math.round(v * 4) & 65535)
        w.set([
          rec.id, rec.sort | (rec.form << 8) | (2 << 16) | (rec.flags << 24),
          Math.round(rec.x * 32), Math.round(rec.y * 32), Math.round(rec.z * 32),
          rec.yaw, q[0] | (q[1] << 16), q[2] | (80 << 16),
          rec.kinds[0] | (rec.kinds[1] << 16), rec.kinds[2], 0, 0,
          (-4 & 65535) | (-11 << 16), 4 | (-5 << 16), rec.seed, 0,
        ])
        return w
      }

      async function renderMeanLuma({ rec, cam, sunDir, day, rain, nightZ, lightSun, lightFill, skyHoriz, lamp }) {
        const store = new Fittings('desktop')
        store.update(rec.x, rec.z)
        const ask = store.nextRequest(0)
        store.hear({ kind: 'fittings', id: ask.id, words: makeWire(rec), text: new Uint8Array(0) }, 0)
        store.pack()

        const gf = new Float32Array(GLOBALS_BYTES / 4)
        gf.set(cam.eye, 0)
        gf.set(norm(sunDir), 16)
        gf[26] = day
        gf.set([...lightSun, day > 0.2 ? 0.6 : 0.0], GLOBALS_LIGHT_SUN_F32)
        gf.set([...lightFill, day > 0.2 ? 0.8 : 0.25], GLOBALS_LIGHT_SUN_F32 + 4)
        gf.set([...skyHoriz, 0.5], GLOBALS_LIGHT_SUN_F32 + 8)
        gf.set([...skyHoriz, 0.0], GLOBALS_LIGHT_SUN_F32 + 12)
        gf.set([rain, rain, nightZ, 0], GLOBALS_LIGHT_SUN_F32 + 28)
        gf.set([1, 1, 0, 0], GLOBALS_SKY_GAIN_F32)
        dev.queue.writeBuffer(globals, 0, gf)

        lights.beginFrame(cam, 0, 0, 0, 'high', nightZ, rain, 0)
        if (lamp) lights.addPoint(lamp.at[0], lamp.at[1], lamp.at[2], lamp.rgb[0], lamp.rgb[1], lamp.rgb[2], 160, 40, 1.0, 10, 1)
        lights.finishFrame()

        const ok = viewPass.prepare({ size: [S, S], color: colour, depth }, cam, store, world, 1.0)
        if (!ok) return 0
        const enc = dev.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: colour.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        })
        viewPass.record(pass)
        pass.end()
        enc.copyTextureToBuffer({ texture: colour }, { buffer: readback, bytesPerRow }, [S, S])
        dev.queue.submit([enc.finish()])
        await readback.mapAsync(GPUMapMode.READ)
        const raw = new Uint16Array(readback.getMappedRange())
        let sum = 0, count = 0
        for (let i = 0; i < raw.length; i += 4) {
          if (f16(raw[i + 3]) < 0.5) continue
          const r = f16(raw[i]), g = f16(raw[i + 1]), b = f16(raw[i + 2])
          sum += 0.2126 * r + 0.7152 * g + 0.0722 * b
          count++
        }
        readback.unmap()
        return count > 0 ? sum / count : 0
      }

      const daySun = [0.85, 0.78, 0.68], dayFill = [0.24, 0.27, 0.34], daySky = [0.45, 0.58, 0.76]
      const nightFill = [0.02, 0.025, 0.038], nightSky = [0.03, 0.04, 0.06]
      const PLASTER_KIND = 9, IRON_KIND = 12
      const mats = materials(), pal = palette()
      // Plaster material (stuff=9, own=0) linear albedo with neutral seed (tone ~1.0 at seed=128<<10)
      const SEED_NEUTRAL = 128 << 10
      const plasterLum = 0.2126 * mats[9 * 8] + 0.7152 * mats[9 * 8 + 1] + 0.0722 * mats[9 * 8 + 2]
      void pal

      // 1. Awning canvas top & underside (dry vs rain=0.85)
      const awning = { id: 101, sort: SORT.Awning, form: 0, flags: 0, x: 50, y: 60, z: 50, yaw: 0, size: [40, 10, 12], kinds: [PLASTER_KIND, PLASTER_KIND, IRON_KIND], seed: SEED_NEUTRAL }
      const topCam = lookAt([50, 74, 64], [50, 56, 56])
      const underCam = lookAt([50, 36, 56], [50, 50.75, 56], [0, 0, 1])
      const awningTopDry = await renderMeanLuma({ rec: awning, cam: topCam, sunDir: [0, 0.85, 0.52], day: 1, rain: 0, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })
      const awningTopWet = await renderMeanLuma({ rec: awning, cam: topCam, sunDir: [0, 0.85, 0.52], day: 1, rain: 0.85, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })
      const awningUnderDry = await renderMeanLuma({ rec: awning, cam: underCam, sunDir: [0, 0.85, 0.52], day: 1, rain: 0, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })
      const awningUnderWet = await renderMeanLuma({ rec: awning, cam: underCam, sunDir: [0, 0.85, 0.52], day: 1, rain: 0.85, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })

      // 2. Painted ironwork (FireEscape deck top at specular reflection angle, dry vs rain=0.85)
      const iron = { id: 102, sort: SORT.FireEscape, form: 0, flags: 0, x: 50, y: 60, z: 50, yaw: 0, size: [30, 32, 11], kinds: [IRON_KIND, IRON_KIND, IRON_KIND], seed: SEED_NEUTRAL }
      const ironCam = lookAt([50, 62, 74], [50, 50, 55.5])
      const ironDry = await renderMeanLuma({ rec: iron, cam: ironCam, sunDir: [0, 0.544, -0.839], day: 1, rain: 0, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })
      const ironWet = await renderMeanLuma({ rec: iron, cam: ironCam, sunDir: [0, 0.544, -0.839], day: 1, rain: 0.85, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })

      // 3. Enamel sign board: (a) off-specular daylight diffuse preserves albedo (`wetDarken = 1.0`),
      // and (b) grazing angle under overcast sky IBL increases sheen cleanly as roughness tightens `0.32 -> 0.12`.
      const unlitSign = { id: 103, sort: SORT.Fascia, form: 0, flags: 0, x: 50, y: 60, z: 50, yaw: 0, size: [36, 7, 1.5], kinds: [PLASTER_KIND, PLASTER_KIND, IRON_KIND], seed: SEED_NEUTRAL }
      const litSign = { ...unlitSign, id: 104, flags: 1 }
      const signGrazing = lookAt([70, 52.5, 56], [50, 56.5, 51.5])
      const signFront = lookAt([50, 56.5, 65], [50, 56.5, 51.5])
      const enamelDiffuseDry = await renderMeanLuma({ rec: unlitSign, cam: signFront, sunDir: [0, 0.85, 0.52], day: 1, rain: 0, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })
      const enamelDiffuseWet = await renderMeanLuma({ rec: unlitSign, cam: signFront, sunDir: [0, 0.85, 0.52], day: 1, rain: 0.85, nightZ: 0, lightSun: daySun, lightFill: dayFill, skyHoriz: daySky })
      const enamelGrazingDry = await renderMeanLuma({ rec: unlitSign, cam: signGrazing, sunDir: [0, 1, 0], day: 1, rain: 0, nightZ: 0, lightSun: [0, 0, 0], lightFill: dayFill, skyHoriz: daySky })
      const enamelGrazingWet = await renderMeanLuma({ rec: unlitSign, cam: signGrazing, sunDir: [0, 1, 0], day: 1, rain: 0.85, nightZ: 0, lightSun: [0, 0, 0], lightFill: dayFill, skyHoriz: daySky })

      // 4. Night unlit sign readability floor (>= 0.22), street-lamp lift, and lit vs unlit contrast
      const unlitNight = await renderMeanLuma({ rec: unlitSign, cam: signFront, sunDir: [0, -1, 0], day: 0, rain: 0, nightZ: 1, lightSun: [0, 0, 0], lightFill: nightFill, skyHoriz: nightSky })
      const unlitNightLamp = await renderMeanLuma({
        rec: unlitSign, cam: signFront, sunDir: [0, -1, 0], day: 0, rain: 0, nightZ: 1, lightSun: [0, 0, 0], lightFill: nightFill, skyHoriz: nightSky,
        lamp: { at: [50, 60, 62], rgb: [2.4, 1.65, 0.85] },
      })
      const litNight = await renderMeanLuma({ rec: litSign, cam: signFront, sunDir: [0, -1, 0], day: 0, rain: 0, nightZ: 1, lightSun: [0, 0, 0], lightFill: nightFill, skyHoriz: nightSky })

      const valErr = (await dev.popErrorScope())?.message ?? null
      viewPass.destroy()
      colour.destroy(); depth.destroy(); readback.destroy(); skyTex.destroy()
      globals.destroy(); shadeExtra.destroy()
      return {
        awningTopDry, awningTopWet, awningUnderDry, awningUnderWet,
        ironDry, ironWet,
        enamelDiffuseDry, enamelDiffuseWet, enamelGrazingDry, enamelGrazingWet,
        unlitNight, unlitNightLamp, litNight, signAlbedoLum: plasterLum,
        validationError: valErr,
      }
    } finally {
      dev.destroy()
    }
  })

  try {
    // ── Pass 1: Desktop default (`?fittings` omitted — must be ON by default!) ──
    const fitSess = await openSession({
      query: baseQuery,
      viewport: { width: desktopW, height: desktopH },
      setup: 'ultra',
      expectFittings: true,
    })

    let clayPose, closePick, desktopSnap, desktopPipelines, materialProbe = null
    let clayDryFit, clayWetDuskFit, closeDryFit, closeWetFit
    let closeView, closeFittings

    try {
      await fitSess.settle(2500)
      const initial = await fitSess.page.evaluate(([x, z, yaw]) => {
        const e = globalThis.engine
        const gy = e.ground(x, z)
        return { x, y: gy + 1.8, z, yaw, pitch: 0.04 }
      }, [CLAY_START[0], CLAY_START[1], CLAY_YAW])
      clayPose = initial
      await fitSess.setPose(clayPose, { hour: 13.5, rain: 0 })
      await fitSess.settle(2500)

      desktopSnap = await fitSess.page.evaluate(() => globalThis.engine.fittings())
      desktopPipelines = await fitSess.page.evaluate(() => globalThis.engine.pipelines)
      const clayInfo = await fitSess.page.evaluate(() => {
        const e = globalThis.engine
        const f = e.fittings()
        return { view: e.view(), near: f.nearFittings(80) }
      })
      clayDryFit = await fitSess.shoot('clay-day-dry-fittings')

      const groundLookup = await fitSess.page.evaluate((list) => {
        const e = globalThis.engine
        const out = []
        for (const f of list) {
          const stand = f.sort === 4 ? 11.5 : 8.5
          const cx = f.x / 10 + Math.sin(f.yaw) * stand - Math.cos(f.yaw) * 2.5
          const cz = f.z / 10 + Math.cos(f.yaw) * stand + Math.sin(f.yaw) * 2.5
          out.push([`${cx.toFixed(2)},${cz.toFixed(2)}`, e.ground(cx, cz)])
        }
        return out
      }, clayInfo.near)
      const groundMap = new Map(groundLookup)
      closePick = chooseCloseUpPose(clayInfo.near, (cx, cz) => groundMap.get(`${cx.toFixed(2)},${cz.toFixed(2)}`) ?? 40)
      if (!closePick) {
        const fx = CLAY_START[0] + CLAY_DIR_X * 22, fz = CLAY_START[1] + CLAY_DIR_Z * 22
        const fy = await fitSess.page.evaluate(([x, z]) => globalThis.engine.ground(x, z) + 1.8, [fx, fz])
        closePick = { fitting: clayInfo.near[0] ?? null, pose: { x: fx, y: fy, z: fz, yaw: CLAY_YAW + 0.35, pitch: 0.14 } }
      }

      await fitSess.setPose(closePick.pose, { hour: 13.5, rain: 0 })
      await fitSess.settle(2000)
      const closeInfo = await fitSess.page.evaluate(() => {
        const e = globalThis.engine
        return { view: e.view(), near: e.fittings().nearFittings(45) }
      })
      closeView = closeInfo.view
      closeFittings = closeInfo.near
      closeDryFit = await fitSess.shoot('closeup-fitting-dry')

      // Wet comparison at identical pose & hour (rain 0 -> 0.85)
      await fitSess.setPose(closePick.pose, { hour: 13.5, rain: 0.85 })
      await fitSess.settle(2500)
      closeWetFit = await fitSess.shoot('closeup-fitting-wet')

      // Wet dusk street look on Clay & Powell
      await fitSess.setPose(clayPose, { hour: 18.8, rain: 0.85 })
      await fitSess.settle(3000)
      clayWetDuskFit = await fitSess.shoot('clay-wet-dusk-fittings')

      const desktopErrs = await fitSess.collectErrors()
      const budgetErrs = evaluateFittingBudgets('desktop', desktopSnap)
      const gpuMb = ((desktopSnap.view?.bufferBytes ?? 0) / 1e6).toFixed(2)
      check(
        budgetErrs.length === 0,
        `desktop default fittings ON & within budgets (${desktopSnap.view?.fittings ?? 0} fittings, ${desktopSnap.view?.draws ?? 0} draws, ${desktopSnap.view?.triangles ?? 0} tris, ${gpuMb} MB GPU)${budgetErrs.length ? ` — ${budgetErrs.join('; ')}` : ''}`,
      )
      check((desktopPipelines?.latePipelineCompiles ?? -1) === 0, `desktop zero latePipelineCompiles (got ${desktopPipelines?.latePipelineCompiles})`)
      check(desktopErrs.gpuErrors.length === 0, `desktop zero WebGPU validation errors${desktopErrs.gpuErrors.length ? ` (${desktopErrs.gpuErrors.join('; ').slice(0, 300)})` : ''}`)
      check(desktopErrs.pageErrors.length === 0, `desktop zero page errors${desktopErrs.pageErrors.length ? ` (${desktopErrs.pageErrors.join('; ').slice(0, 300)})` : ''}`)

      // Isolated Dawn GPU material & night unlit-sign linear-HDR probe (runs on a separate WebGPU device).
      if (!isBuilt) {
        materialProbe = await runGpuMaterialProbe(fitSess.page)
        check(!materialProbe?.validationError, `isolated Dawn fittings material probe zero validation errors${materialProbe?.validationError ? ` (${materialProbe.validationError})` : ''}`)
        const probeErrs = evaluateMaterialProbe(materialProbe)
        check(
          probeErrs.length === 0,
          `Dawn GPU wetness & night unlit sign probe (awning wet/dry ${(materialProbe ? materialProbe.awningTopWet / Math.max(materialProbe.awningTopDry, 1e-6) : 0).toFixed(2)}, iron ${(materialProbe?.ironDry ?? 0).toFixed(3)}->${(materialProbe?.ironWet ?? 0).toFixed(3)}, enamel diff ${(materialProbe?.enamelDiffuseDry ?? 0).toFixed(3)}->${(materialProbe?.enamelDiffuseWet ?? 0).toFixed(3)} graz ${(materialProbe?.enamelGrazingDry ?? 0).toFixed(3)}->${(materialProbe?.enamelGrazingWet ?? 0).toFixed(3)}, unlit/albedo ${(materialProbe ? materialProbe.unlitNight / Math.max(materialProbe.signAlbedoLum, 1e-6) : 0).toFixed(2)}, lamp ${(materialProbe?.unlitNightLamp ?? 0).toFixed(3)})${probeErrs.length ? ` — ${probeErrs.join('; ')}` : ''}`,
        )
      }
    } finally {
      await fitSess.context.close().catch(() => {})
    }

    // ── Pass 2: Desktop `?fittings=0` legacy comparator ──
    const legacySess = await openSession({
      query: `${baseQuery}&fittings=0`,
      viewport: { width: desktopW, height: desktopH },
      setup: 'ultra',
      expectFittings: false,
    })
    let clayDryLegacy, clayWetDuskLegacy, closeDryLegacy
    try {
      await legacySess.setPose(clayPose, { hour: 13.5, rain: 0 })
      await legacySess.settle(2500)
      const legacySnap = await legacySess.page.evaluate(() => globalThis.engine.fittings())
      check(legacySnap.enabled === false && legacySnap.view === null, '`?fittings=0` cleanly disables fittings for A/B comparison')
      clayDryLegacy = await legacySess.shoot('clay-day-dry-legacy')

      await legacySess.setPose(closePick.pose, { hour: 13.5, rain: 0 })
      await legacySess.settle(2000)
      closeDryLegacy = await legacySess.shoot('closeup-fitting-legacy')

      await legacySess.setPose(clayPose, { hour: 18.8, rain: 0.85 })
      await legacySess.settle(3000)
      clayWetDuskLegacy = await legacySess.shoot('clay-wet-dusk-legacy')
    } finally {
      await legacySess.context.close().catch(() => {})
    }

    // ── Pass 3: Phone default (`?tier=phone`, `?fittings` omitted — must be ON by default & within phone caps!) ──
    const phoneSess = await openSession({
      query: `${baseQuery}&tier=phone`,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      setup: 'med',
      expectFittings: true,
    })
    let phoneSnap, phonePipelines
    try {
      await phoneSess.setPose(clayPose, { hour: 13.5, rain: 0 })
      await phoneSess.settle(2500)
      phoneSnap = await phoneSess.page.evaluate(() => globalThis.engine.fittings())
      phonePipelines = await phoneSess.page.evaluate(() => globalThis.engine.pipelines)
      const phoneErrs = await phoneSess.collectErrors()
      const phoneBudgetErrs = evaluateFittingBudgets('phone', phoneSnap)
      const phoneGpuMb = ((phoneSnap.view?.bufferBytes ?? 0) / 1e6).toFixed(2)
      check(
        phoneBudgetErrs.length === 0,
        `phone default fittings ON & within budgets (${phoneSnap.view?.fittings ?? 0} fittings, ${phoneSnap.view?.draws ?? 0} draws, ${phoneSnap.view?.triangles ?? 0} tris, ${phoneGpuMb} MB GPU)${phoneBudgetErrs.length ? ` — ${phoneBudgetErrs.join('; ')}` : ''}`,
      )
      check((phonePipelines?.latePipelineCompiles ?? -1) === 0, `phone zero latePipelineCompiles (got ${phonePipelines?.latePipelineCompiles})`)
      check(phoneErrs.gpuErrors.length === 0, `phone zero WebGPU validation errors${phoneErrs.gpuErrors.length ? ` (${phoneErrs.gpuErrors.join('; ').slice(0, 300)})` : ''}`)
      check(phoneErrs.pageErrors.length === 0, `phone zero page errors${phoneErrs.pageErrors.length ? ` (${phoneErrs.pageErrors.join('; ').slice(0, 300)})` : ''}`)
    } finally {
      await phoneSess.context.close().catch(() => {})
    }

    // ── Live Street Wet-vs-Dry Delta Check ──
    const closeRects = closeFittings.map((f) => projectFittingRect(f, closeView, desktopW, desktopH)).filter(Boolean)
    const activeRects = closeRects.length ? closeRects : [{ x0: Math.round(desktopW * 0.2), y0: Math.round(desktopH * 0.15), x1: Math.round(desktopW * 0.8), y1: Math.round(desktopH * 0.85) }]
    const wetDryStreet = measureWetDryFitting(closeDryFit, closeWetFit, activeRects)
    check(
      wetDryStreet.pixels >= FITTINGS_LOOK_LIMITS.minFittingPixels &&
      wetDryStreet.meanAbsRgbDelta >= FITTINGS_LOOK_LIMITS.minWetDryStreetDelta,
      `wet vs dry rain response measurable on Clay St fittings (meanAbsRgbDelta ${wetDryStreet.meanAbsRgbDelta.toFixed(2)}, dryLum ${wetDryStreet.dryLum.toFixed(1)} -> wetLum ${wetDryStreet.wetLum.toFixed(1)}, ${(wetDryStreet.changedShare * 100).toFixed(1)}% changed over ${wetDryStreet.pixels} px)`,
    )

    if (outDir) {
      const summary = {
        desktop: { snap: desktopSnap, latePipelineCompiles: desktopPipelines?.latePipelineCompiles ?? null },
        phone: { snap: phoneSnap, latePipelineCompiles: phonePipelines?.latePipelineCompiles ?? null },
        wetDryStreet,
        materialProbe,
        images: [
          'clay-day-dry-fittings.png',
          'clay-day-dry-legacy.png',
          'clay-wet-dusk-fittings.png',
          'clay-wet-dusk-legacy.png',
          'closeup-fitting-dry.png',
          'closeup-fitting-wet.png',
          'closeup-fitting-legacy.png',
        ],
        captured: Boolean(clayDryFit && clayDryLegacy && clayWetDuskFit && clayWetDuskLegacy && closeDryFit && closeWetFit && closeDryLegacy),
      }
      writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
    }
  } catch (e) {
    check(false, `fittings-look: ${String(e?.stack ?? e).slice(0, 500)}`)
  } finally {
    await browser.close().catch(() => {})
    site.stop?.()
    back()
  }

  console.log(failures.length ? `fittings-look: FAILED (${failures.length})` : 'fittings-look: ok')
  process.exit(failures.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--cpu')) {
    runCpuSelfTest()
  } else {
    await runGpuGate()
  }
}
