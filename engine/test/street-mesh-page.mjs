// A sleeping mesh car draws its mesh (#584, page/street-mesh.ts), read from the drawn frame: the shader probe says what
// drew the pixel at a parked car's middle ('hero-solid' is a hero mesh, 'piece-solid' a voxel look). Every street car
// is the Interceptor (`?streetModel=patrol`, the release's mesh car). Fails with the switch off, as main draws today:
// a parked mesh car 20 m and 60 m off is its voxel look. Takes frames and reads frame time and the hero GPU cache.
// `--handover` also walks up to one until it wakes and asserts the pixel stays a hero mesh through the hand-over. It is
// opt-in and unproven: writing `engine.pose` does not move the walker, so the car never wakes (2026-12-05, Mac run).
//
//   node test/street-mesh-page.mjs [--mode on|off] [--dist DIR | --no-build] [--shots DIR] [--json FILE] [--at x,z] [--handover]
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const mode = arg('mode', 'on')
const dist = resolve(here, arg('dist', 'dist-sf'))
const shots = arg('shots', join(homedir(), '.cache', 'vw-farcars', 'frames'))
const [atX, atZ] = arg('at', '53550,67100').split(',').map(Number)
const failures = [], report = { mode, shots: {}, probes: {}, perf: {} }
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

if (!has('no-build') && !arg('dist', null)) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })

const settle = (page) => page.waitForFunction(() => { const s = globalThis.engine?.world?.stats; return s && s.wanted === 0 && s.stale === 0 }, null, { timeout: 60_000, polling: 250 }).catch(() => null)

/** Puts the eye `dist` m from car `c` along its kerb, `up` m above the ground, looking at it, flying (wakes nothing). */
const lookAt = (page, c, dist, up = 2.2, side = 0) => page.evaluate(({ c, dist, up, side }) => {
  const e = globalThis.engine
  const fx = Math.cos(c.heading), fz = Math.sin(c.heading), rx = -fz, rz = fx
  const px = (c.x + fx * dist * 10 + rx * side * 10) / 10, pz = (c.z + fz * dist * 10 + rz * side * 10) / 10
  e.me.walk(false)
  const dx = c.x / 10 - px, dz = c.z / 10 - pz, py = e.ground(px, pz) + up
  Object.assign(e.pose, { x: px, y: py, z: pz, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(c.y / 10 + 0.8 - py, Math.hypot(dx, dz)) })
}, { c, dist, up, side })

/** What drew the pixel at car `id`'s middle (0.8 m up), read from the next frame. */
const probeCar = (page, id) => page.evaluate(async (id) => {
  const e = globalThis.engine
  const c = e.street.snapshot(e.pose.x * 10, e.pose.z * 10, 3000).find((s) => s.id === id)
  if (!c) return { source: 'gone' }
  const px = e.project([c.x, c.y + 8, c.z])
  if (!px) return { source: 'behind' }
  const [hit] = await e.probePixels([[px[0] / innerWidth, px[1] / innerHeight]])
  return { source: hit?.source ?? 'none', living: c.living, d: Math.hypot(c.x / 10 - e.pose.x, c.z / 10 - e.pose.z) }
}, id)

const perf = async (page, ms = 3000) => page.evaluate(async (ms) => {
  const e = globalThis.engine, frames = [], gpu = [], counts = []
  const end = performance.now() + ms
  while (performance.now() < end) {
    await new Promise((r) => requestAnimationFrame(r))
    frames.push(e.frameMs); if (e.gpuMs) gpu.push(e.gpuMs); counts.push(e.streetMeshCount ?? 0)
  }
  const med = (a) => a.length ? a.slice().sort((x, y) => x - y)[a.length >> 1] : null
  const p90 = (a) => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.9)] : null
  const cache = e.heroCache ?? []
  return { frameMs: med(frames), frameP90: p90(frames), gpuMs: med(gpu), meshCars: Math.max(...counts, 0), heroAssets: cache.length,
    heroRefs: cache.reduce((n, c) => n + c.refs, 0), heroBytes: cache.reduce((n, c) => n + (c.bytes?.total ?? 0), 0),
    jsHeap: performance.memory?.usedJSHeapSize ?? null }
}, ms)

try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } })
  const page = await context.newPage()
  page.on('pageerror', (e) => { console.error('PAGEERROR:', e.message); failures.push(`pageerror: ${e.message}`) })
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) console.error('CONSOLE:', m.text().slice(0, 300)); if (/street mesh/.test(m.text())) console.warn(m.text()) })
  await page.goto(`${site.url}/sf/index.html?hour=13&rest=0&streetModel=patrol&streetMesh=${mode === 'on' ? 1 : 0}`)
  await page.waitForFunction(() => globalThis.engine?.seen?.near > 0 && globalThis.engine.explore && globalThis.engine.street?.ready, null, { timeout: 240_000 })
  await page.waitForFunction(() => globalThis.engine.explore.state === 'in', null, { timeout: 90_000 }).catch(() => null)
  await page.evaluate(({ x, z }) => { const e = globalThis.engine; e.me.walk(false); Object.assign(e.pose, { x, y: e.ground(x, z) + 30, z, yaw: 0, pitch: -0.4 }); e.fov = 60 }, { x: atX, z: atZ })
  await settle(page)
  await page.waitForTimeout(6000)
  const parked = await page.evaluate(() => { const e = globalThis.engine; return e.street.snapshot(e.pose.x * 10, e.pose.z * 10, 1500).filter((c) => c.kind === 'parked' && c.modelId === 'patrol' && !c.living) })
  check(parked.length >= 3, `parked Interceptors near (${atX}, ${atZ}): ${parked.length}`)
  if (parked.length) {
    const target = parked[0]
    for (const d of [5, 20, 60]) {
      await lookAt(page, target, d, d < 10 ? 1.6 : d < 40 ? 2.5 : 5)
      await settle(page)
      await page.waitForTimeout(d === 5 ? 2500 : 1500)
      const hit = await probeCar(page, target.id)
      report.probes[`parked-${d}m`] = hit
      const path = join(shots, `${mode}-parked-${d}m.png`)
      await page.screenshot({ path }); report.shots[`parked-${d}m`] = path
      if (d >= 20) check(hit.source === 'hero-solid' && !hit.living, `a parked Interceptor ${d} m off draws its mesh, asleep (${JSON.stringify(hit)})`)
      else console.log(`  ..   at ${d} m: ${JSON.stringify(hit)}`)
    }
    // A row of parked cars from above and along the kerb: the dense view for frame time.
    await lookAt(page, target, 35, 12, 4)
    await settle(page); await page.waitForTimeout(2000)
    report.perf.row = await perf(page)
    const rowPath = join(shots, `${mode}-row.png`); await page.screenshot({ path: rowPath }); report.shots.row = rowPath
    console.log(`  ..   row: ${JSON.stringify(report.perf.row)}`)
  }
  // Traffic passing: the eye beside a lane, a moving Interceptor in sight.
  const moving = await page.evaluate(() => { const e = globalThis.engine; return e.street.snapshot(e.pose.x * 10, e.pose.z * 10, 1500).filter((c) => c.kind === 'traffic' && c.modelId === 'patrol' && !c.living && c.v > 20) })
  if (moving.length) {
    await lookAt(page, moving[0], 14, 2.2, 3)
    await page.waitForTimeout(400)
    const hit = await probeCar(page, moving[0].id)
    report.probes.traffic = hit
    const path = join(shots, `${mode}-traffic.png`); await page.screenshot({ path }); report.shots.traffic = path
    console.log(`  ..   traffic: ${JSON.stringify(hit)}`)
  } else console.log('  ..   no moving Interceptor in sight')
  // The hand-over (switch on): on foot from 22 m to 6 m of a parked one, a step every probe; it wakes at 16 m.
  if (mode === 'on' && has('handover') && parked.length > 1) {
    const c = parked[1]
    await lookAt(page, c, 22, 1.6, 2)
    await page.evaluate(() => globalThis.engine.me.walk(true))
    await settle(page); await page.waitForTimeout(1500)
    const seen = []
    for (let k = 0; k < 60; k++) {
      await page.evaluate(({ c, k }) => {
        const e = globalThis.engine, d = Math.max(6, 22 - k * 0.4)
        const fx = Math.cos(c.heading), fz = Math.sin(c.heading), rx = -fz, rz = fx
        const px = (c.x + fx * d * 10 + rx * 20) / 10, pz = (c.z + fz * d * 10 + rz * 20) / 10
        Object.assign(e.pose, { x: px, z: pz, yaw: Math.atan2(c.x / 10 - px, -(c.z / 10 - pz)) })
      }, { c, k })
      seen.push(await probeCar(page, c.id))
      if (k === 30) await page.screenshot({ path: join(shots, `${mode}-handover.png`) })
    }
    report.probes.handover = seen
    const woke = seen.findIndex((s) => s.living)
    const voxel = seen.filter((s) => s.source === 'piece-solid').length
    check(woke >= 0, `the parked Interceptor woke as someone walked up (at probe ${woke})`)
    check(voxel === 0, `its middle stayed a hero mesh through the hand-over (${voxel} voxel probes of ${seen.length}: ${seen.map((s) => s.source[0] + (s.living ? '*' : '')).join('')})`)
  }
} finally {
  await browser.close()
  site.close?.()
  back()
}
if (arg('json', null)) writeFileSync(arg('json', null), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report.perf))
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
