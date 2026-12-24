// A street by day, read from real frames of the built city (#2569, #2571). Mission St between 7th and 8th, looking
// north-east: at 12:30 the road lies in the sun, at 15:00 and 17:24 in the houses' shade, with downtown at its end.
//   - The road in shade is dark but not black: on sRGB 0 to 255 its middle grey is 42 or more (22 to 37 before), and it is
//     between 3 % and 35 % of the light of the same road in the sun at noon. Open shade under a clear sky is 3 to 4 stops under the
//     sun (a photographer's rule: f/16 in the sun is f/5.6 to f/4 in open shade), which is 6 to 13 %; the eye's own
//     adaptation lifts it from there.
//   - The towers keep their windows: of the distant city's own pixels at most a tenth are burnt out, 247 or more in every
//     channel (74 to 94 % before; a sunlit white house near the camera has 4 %). What is the distant city is told by
//     drawing the same frame without it.
//
//   node test/day-street.mjs [--dist dist-sf [--built | --code <engine folder>]] [--png <folder>]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { arg, CHROME, has, here, IGPU, launchChrome, shotBuffer, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { decodePng } from './sf-towers.mjs'

const given = arg('dist', process.env.ENGINE_SF_DIST ?? 'dist-sf'), dist = isAbsolute(given) ? given : resolve(here, given), png = arg('png', '')
if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`nothing was read: ${join(dist, 'sf', 'index.html')} is missing (build SF: node sf/build.mjs --fast --out <dir>, and pass --dist <dir>)`); process.exit(1) }
if (png) mkdirSync(png, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const linear = (v) => (v / 255) ** 2.2

const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await launchChrome({ ...CHROME })
const site = has('built') ? await (await import('../player/serve.mjs')).plain(dist, '127.0.0.1') : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, bypassCSP: true })
  if (!IGPU) await mirrorPage(context)
  await context.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
  const page = await context.newPage(), errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${site.url}/sf/index.html?at=51734,120,68661&look=45,0&walk=1&first=0&arrival=0&intro=0&hour=12.5&rain=0&cars=0&people=0&scale=1`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 200_000 })
  // The eye of the chase camera: 2.4 m over the road, looking along it.
  const stand = () => page.evaluate(() => { const e = globalThis.engine; e.me.walk(false); Object.assign(e.pose, { x: 51734, y: e.ground(51734, 68661) + 2.4, z: 68661, yaw: Math.PI / 4, pitch: -0.03 }) })
  const settle = async (ms) => { await page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 }, null, { timeout: 60_000 }).catch(() => {}); await page.waitForTimeout(ms) }
  // A visit that asks for a place by its cells opens on the settings page: shut, or it is what the picture shows.
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Resume' && b.offsetParent)?.click())
  // Traffic stops behind whoever stands in the road and hides it: the cars, their wheels and their shade are not drawn.
  await page.evaluate(() => { for (const part of ['hero', 'heroAux', 'pieces', 'wheels', 'under', 'dynShadows']) globalThis.engine.off.add(part) })
  await stand(); await settle(4000); await stand()
  const shoot = async (name) => { const buf = await shotBuffer(page, { requireCanvas: true }); if (png) writeFileSync(join(png, `${name}.png`), buf); return decodePng(buf) }
  const seen = {}
  for (const hour of [12.5, 15, 17.4]) {
    await page.evaluate((h) => { globalThis.engine.hour = h }, hour)
    await settle(9000)
    const all = await shoot(`day-street-${hour}`)
    await page.evaluate(() => globalThis.engine.off.add('far')); await page.waitForTimeout(700)
    const near = await shoot(`day-street-${hour}-near`)
    await page.evaluate(() => globalThis.engine.off.delete('far')); await page.waitForTimeout(700)
    const { w, h, data } = all, step = data.length / (w * h)
    // The road: the middle of the picture's foot, clear of the painted line by the median.
    const road = []
    for (let y = Math.round(h * 0.62); y < h * 0.86; y += 2) for (let x = Math.round(w * 0.3); x < w * 0.62; x += 2) { const o = (y * w + x) * step; road.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]) }
    road.sort((a, b) => a - b)
    let far = 0, burnt = 0
    for (let y = 0; y < h * 0.5; y++) for (let x = 0; x < w; x++) {
      const o = (y * w + x) * step
      if (Math.abs(data[o] - near.data[o]) + Math.abs(data[o + 1] - near.data[o + 1]) + Math.abs(data[o + 2] - near.data[o + 2]) < 40) continue
      far++; if (Math.min(data[o], data[o + 1], data[o + 2]) >= 247) burnt++
    }
    seen[hour] = { road: road[road.length >> 1], far, burnt: burnt / Math.max(1, far) }
    console.log(`  ${hour} h: road ${seen[hour].road.toFixed(0)}, distant city ${far} pixels, ${(seen[hour].burnt * 100).toFixed(1)} % burnt out`)
  }
  const sun = seen[12.5].road
  check(sun >= 85 && sun <= 150, `the road in the sun is a middle grey (${sun.toFixed(0)}, 85 to 150)`)
  for (const hour of [15, 17.4]) {
    const share = linear(seen[hour].road) / linear(sun)
    check(seen[hour].road >= 42 && share >= 0.03 && share <= 0.35, `at ${hour} h the shaded road is dark, not black (${seen[hour].road.toFixed(0)} of 255; ${(share * 100).toFixed(0)} % of the light of the sunny one)`)
  }
  for (const hour of [12.5, 15, 17.4]) check(seen[hour].far > 2000 && seen[hour].burnt <= 0.1, `at ${hour} h the distant towers are not burnt out (${(seen[hour].burnt * 100).toFixed(1)} % of ${seen[hour].far} pixels)`)
  check(!errors.length, `no page errors${errors.length ? ` (${errors.join('; ').slice(0, 300)})` : ''}`)
} catch (e) { check(false, `day-street: ${String(e).slice(0, 400)}`) } finally { await browser.close().catch(() => {}); site.stop?.(); back() }
console.log(failures.length ? `day-street: FAILED (${failures.length})` : 'day-street: ok')
process.exit(failures.length ? 1 : 0)
