// A street on a hill reads as one smooth slope in the sun, not a stair of dark lines (#704). The ground is cells
// 10 cm high, so a hill is terraces a cell high, one every metre or two; each riser shaded the cell or two of road
// below it whenever the sun came from up the hill, and the independent look beside photographs found dark lines
// across both lanes every 2 to 4 m on every grade over 4% (Broadway, Union, Chestnut, Hyde). The march now asks a
// shaded tread whether what is towards the sun is only the next terrace (march-shade.ts `terraceUpSun`).
//
//   node test/sf-terraces.mjs [--dist dist-sf] [--no-build] [--shots ~/.village/engine/sf/terraces]
//   node test/sf-terraces.mjs --selftest        the stripe metric on synthetic frames; no browser, no GPU
//
// At three of Course 1's hills, afternoon sun up the hill, a camera at 2.4 m looking up the road, it reads a strip of
// sunlit carriageway (clear of the centre line, kerbs and parked cars) row by row: a row whose darkest quarter is well
// under the rows round it is a dark line across the road. The same folder is opened twice, `?terraceSun=0` (the
// shading before: it must show the lines, or the strip is not measuring what it claims) and as it ships (it must
// not). And at a level street (The Embarcadero) the two must be the same picture: the change is only on hills.
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { decodePng } from '../sf/corridor-shots.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'terraces'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/**
 * Poses (metres, degrees) from the look's spots (#704, g3-look/spots.json), and per pose the strips of road to read
 * (pixels of a 1280 x 720 frame, clear of the minimap and the keys over the picture). The hour is the look's 14:00,
 * when the sun is up the hill on Broadway and Chestnut.
 */
export const HILLS = [
  { id: 'broadway-uphill', x: 52015, z: 66481.5, heading: -99.5, hour: 14, strips: [[280, 430, 580, 700], [690, 440, 1100, 700]] },
  { id: 'chestnut-uphill', x: 51251.7, z: 65863.1, heading: -99.5, hour: 14, strips: [[280, 420, 590, 700], [690, 420, 860, 700]] },
  // Hyde (18 to 20%) shows only faint lines before as after, fainter than DARK, which are not the terraces' shadow
  // (forcing full sun on every tread leaves them): it is read as a street the change must not make worse.
  { id: 'hyde-lombard', x: 51086.3, z: 65962.2, heading: 170.5, hour: 16, guard: true, strips: [[280, 430, 580, 700]] },
]
export const LEVEL = { id: 'embarcadero-level', x: 53063.5, z: 66324.3, heading: -36, hour: 14 }
/** A row is a dark line when its darkest quarter is under this share of the median of the rows round it. */
export const DARK = 0.9
/** Lines a strip of 250 rows may show and still read as a smooth slope; the old shading showed 8 to 30 a strip. */
export const MOST_LINES = 3

/** Luminance (0-255) of a decoded frame at a pixel. */
const lum = (img, x, y) => { const o = (y * img.width + x) * 3; return 0.2126 * img.rgb[o] + 0.7152 * img.rgb[o + 1] + 0.0722 * img.rgb[o + 2] }
const quantile = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) * q)] }
const median = (xs) => quantile(xs, 0.5)

/**
 * Dark lines across a strip [x0, y0, x1, y1]: each row's light at its darkest quarter (a terrace's shadow runs
 * ragged and crosses a quarter of a lane or more; a patch of paint moves that little), set against the median of
 * the rows from 3 to 8 away on either side. A run of dark rows is one line. Returns the lines and the strip's
 * median light (a strip in shadow says nothing).
 */
export function darkLines(img, [x0, y0, x1, y1]) {
  const rows = []
  for (let y = y0; y < y1; y++) { const r = []; for (let x = x0; x < x1; x += 2) r.push(lum(img, x, y)); rows.push(quantile(r, 0.25)) }
  let lines = 0, inLine = false
  for (let i = 0; i < rows.length; i++) {
    const round = []
    for (let d = 3; d <= 8; d++) { if (i - d >= 0) round.push(rows[i - d]); if (i + d < rows.length) round.push(rows[i + d]) }
    const dark = rows[i] < DARK * median(round)
    if (dark && !inLine) lines++
    inLine = dark
  }
  return { lines, light: median(rows) }
}

/** A synthetic road: smooth light, with a dark row every `every` rows (a terrace's shadow) across `share` of the width. */
const road = (every, share, w = 1280, h = 720) => {
  const rgb = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dark = every > 0 && y % every < 2 && x < w * share, v = dark ? 90 : 150 + ((x * 7 + y * 3) % 5)
    rgb.fill(v, (y * w + x) * 3, (y * w + x) * 3 + 3)
  }
  return { width: w, height: h, rgb }
}
if (has('selftest')) {
  const strip = [280, 430, 580, 700]
  const lined = darkLines(road(14, 0.6), strip).lines, plain = darkLines(road(0, 0), strip).lines, thin = darkLines(road(14, 0.1), strip).lines
  check(lined > MOST_LINES, `a road with a dark row every 14 rows over 60% of its width reads as ${lined} lines (more than ${MOST_LINES})`)
  check(plain === 0, `a smooth road reads as ${plain} lines`)
  check(thin === 0, `a dark row over 10% of the width (a patch of paint, a stray car) reads as ${thin} lines`)
  console.log(failures.length ? `\nFAILED: ${failures.length}` : '\nall ok')
  process.exit(failures.length ? 1 : 0)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!has('no-build')) {
    const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs')], { cwd: here, encoding: 'utf8' })
    if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
    console.log(built.stdout.trim())
  }
  mkdirSync(shots, { recursive: true })
  const back = await turn()
  const browser = await chromium.launch(CHROME)
  const site = await plain(dist, '127.0.0.1')
  const open = async (query) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${site.url}/sf/index.html?people=0&street=0${query}`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 180_000 })
    await page.evaluate(() => globalThis.engine.first?.engage())
    page.errors = errors
    return page
  }
  const settle = (page) => page.waitForFunction(() => { const e = globalThis.engine, s = e.world.stats; return s.wanted === 0 && s.stale === 0 && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0 }, null, { timeout: 90_000, polling: 250 }).catch(() => null)
  const shoot = async (page, at, name) => {
    // Set twice: the visitor's way in (first.ts) is still moving the eye for a while after `engage`.
    const place = () => page.evaluate(({ x, z, heading, hour }) => {
      const e = globalThis.engine
      if (e.me?.on) e.me.walk(false) // flying: on foot the body takes the eye where it stands
      e.scale = 1
      if (e.hour !== hour) e.hour = hour
      Object.assign(e.pose, { x, y: e.ground(x, z) + 2.4, z, yaw: heading * Math.PI / 180, pitch: -3 * Math.PI / 180 })
      e.fov = 60
    }, at)
    await place()
    await page.waitForTimeout(1500)
    await place()
    await page.waitForTimeout(500)
    await settle(page)
    await place()
    await page.waitForTimeout(2500) // the shadows' filters and TAA settle over frames after the world stops changing
    const pose = await page.evaluate(() => { const p = globalThis.engine.pose; return [p.x, p.z] })
    if (Math.hypot(pose[0] - at.x, pose[1] - at.z) > 1) check(false, `${name}: the eye is at ${pose.map((v) => v.toFixed(1)).join(', ')}, not where it was sent`)
    return decodePng(await page.locator('canvas').first().screenshot({ path: join(shots, `${name}.png`) }))
  }
  try {
    // One page at a time: a second page brought up beside one drawing did not come up in three minutes.
    const frames = {}
    let errors = []
    for (const [way, query] of [['before', '&terraceSun=0'], ['after', '']]) {
      const page = await open(query)
      for (const at of [...HILLS, LEVEL]) frames[`${at.id}-${way}`] = await shoot(page, at, `${at.id}-${way}`)
      errors = errors.concat(page.errors)
      await page.context().close()
    }
    for (const hill of HILLS) {
      const old = frames[`${hill.id}-before`], now = frames[`${hill.id}-after`]
      for (const strip of hill.strips) {
        const a = darkLines(old, strip), b = darkLines(now, strip)
        if (!hill.guard) check(a.lines > MOST_LINES, `${hill.id} ${strip.join(',')}: the shading before shows the terraces (${a.lines} lines, light ${Math.round(a.light)}), so the strip measures them`)
        check(b.lines <= MOST_LINES, `${hill.id} ${strip.join(',')}: ${b.lines} dark lines across the sunlit road (at most ${MOST_LINES}; ${a.lines} before), light ${Math.round(b.light)}`)
      }
    }
    const old = frames[`${LEVEL.id}-before`], now = frames[`${LEVEL.id}-after`]
    let differ = 0
    for (let y = 360; y < 720; y += 2) for (let x = 0; x < 1280; x += 2) if (Math.abs(lum(old, x, y) - lum(now, x, y)) > 12) differ++
    const share = differ / (180 * 640)
    check(share < 0.01, `${LEVEL.id}: a level street is the same picture with and without (${(share * 100).toFixed(2)}% of the lower half differs by more than 12)`)
    if (errors.length) check(false, `page errors: ${errors.slice(0, 3).join(' | ')}`)
  } finally {
    await browser.close()
    site.stop()
    back()
  }
  console.log(failures.length ? `\nFAILED: ${failures.length}` : '\nall ok')
  process.exit(failures.length ? 1 : 0)
}
