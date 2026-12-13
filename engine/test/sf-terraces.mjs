// A street on a hill reads as one smooth slope in the sun, not a stair of dark lines (#704). The ground is cells
// 10 cm high, so a hill is terraces a cell high, one every metre or two; each riser shaded the cell or two of road
// below it whenever the sun came from up the hill, and the independent look beside photographs found dark lines
// across both lanes every 2 to 4 m on every grade over 4% (Broadway, Union, Chestnut, Hyde). The march now asks a
// shaded tread whether what is towards the sun is only the next terrace (march-shade.ts `terraceUpSun`).
//
//   node test/sf-terraces.mjs [--dist dist-sf] [--no-build] [--shots ~/.village/engine/sf/terraces]
//   node test/sf-terraces.mjs --selftest        the stripe metric on synthetic frames; no browser, no GPU
//
// At two of Course 1's hills (Broadway and Chestnut), afternoon sun up the hill, a camera at 2.4 m looking up the road,
// it reads two strips of sunlit carriageway, clear of the centre line, the kerbs and the keys over the picture, for
// streaks: a pixel is dark when it is under 0.8 of the same column's rows 3 to 8 away on either side, and a row with
// 5% of its strip dark is a streak row; runs of streak rows are lines. The same folder is opened twice,
// `?terraceSun=0` on unrefined hills (the control must show at least MIN_BEFORE lines in each strip, or the strip is not
// measuring what it claims) and as it ships (at most MOST_LINES). The level Embarcadero must not come out darker.
// (Read off the Ally's frames of PR 792: before 4 and 6 on Broadway and 8 and 9 on Chestnut, after 0 in every strip.)
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { decodePng } from '../sf/corridor-shots.mjs'
import { ROAD_WORDS } from '../page/road-surface.ts'

const dist = resolve(here, arg('dist', 'dist-sf')), shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'terraces'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/**
 * Poses (metres, degrees) from the look's spots (#704, g3-look/spots.json), and the strips of road to read (pixels of a
 * 1280 x 720 frame, clear of the minimap, the keys over the picture and the centre line). 14:00 is when the sun is up
 * the hill on both. Hyde and Union are not read: their frames hold lines that forcing full sun does not remove (Hyde)
 * and kerb and paint inside any strip (Union), so a count there would not say what the shading did.
 */
export const STRIPS = [[280, 430, 590, 700], [700, 440, 1100, 700]]
export const HILLS = [
  { id: 'broadway-uphill', x: 52015, z: 66481.5, heading: -99.5, hour: 14 },
  { id: 'chestnut-uphill', x: 51251.7, z: 65863.1, heading: -99.5, hour: 14 },
]
export const LEVEL = { id: 'embarcadero-level', x: 53063.5, z: 66324.3, heading: -36, hour: 14 }
/** A pixel is dark when it is under this share of the same column's rows 3 to 8 away on either side. */
export const DARK = 0.8
/** A row is a streak row when this share of its strip is dark. */
export const SHARE = 0.05
/** Lines the shading before must show in a strip (measured 4 to 9), and the most the fix may leave (measured 0). */
export const MIN_BEFORE = 2
export const MOST_LINES = 1
/** The most of the level street's lower half that may come out darker than before, by more than 12 of 255 (measured 0.08 to 1.13%; it comes out lighter, 1 to 2%: the fix takes the small dark ticks off it). */
export const MOST_DARKER = 0.02

/** Luminance (0-255) of a decoded frame at a pixel. */
const lum = (img, x, y) => { const o = (y * img.width + x) * 3; return 0.2126 * img.rgb[o] + 0.7152 * img.rgb[o + 1] + 0.0722 * img.rgb[o + 2] }
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }

/**
 * Lines across a strip [x0, y0, x1, y1] of a decoded frame, and the strip's median light (a strip in shadow says
 * nothing). A terrace's shadow is a streak a few tens to a few hundred pixels long and one to four rows thick; it is
 * measured against the same column a few rows up and down, so a patch of paint or the grain of the asphalt, which
 * hold across rows, are not streaks, and a lane-wide ramp of light is not either.
 */
export function streakLines(img, [x0, y0, x1, y1]) {
  const rows = [], samples = Math.ceil((x1 - x0) / 2)
  for (let y = y0; y < y1; y++) {
    let dark = 0
    for (let x = x0; x < x1; x += 2) {
      const round = []
      for (let k = 3; k <= 8; k++) { if (y - k >= y0) round.push(lum(img, x, y - k)); if (y + k < y1) round.push(lum(img, x, y + k)) }
      if (lum(img, x, y) < DARK * median(round)) dark++
    }
    rows.push(dark / samples)
  }
  let lines = 0, inLine = false
  for (const r of rows) { const on = r >= SHARE; if (on && !inLine) lines++; inLine = on }
  const lights = []
  for (let y = y0; y < y1; y += 4) for (let x = x0; x < x1; x += 8) lights.push(lum(img, x, y))
  return { lines, light: median(lights) }
}

/** The share of a frame's lower half that came out darker (by more than 12 of 255) from `old` to `now`, and lighter. */
export function shift(old, now) {
  let darker = 0, lighter = 0, n = 0
  for (let y = 360; y < 720; y += 2) for (let x = 0; x < 1280; x += 2) { const d = lum(now, x, y) - lum(old, x, y); n++; if (d < -12) darker++; else if (d > 12) lighter++ }
  return { darker: darker / n, lighter: lighter / n }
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
  const strip = STRIPS[0]
  const lined = streakLines(road(14, 0.6), strip).lines, plain = streakLines(road(0, 0), strip).lines, speck = streakLines(road(14, 0.03), strip).lines
  check(lined >= MIN_BEFORE, `a road with a dark row every 14 rows over 60% of its width reads as ${lined} lines (at least ${MIN_BEFORE})`)
  check(plain === 0, `a smooth road reads as ${plain} lines`)
  check(speck <= MOST_LINES, `a dark row over 3% of the width (a patch of paint) reads as ${speck} lines (at most ${MOST_LINES})`)
  const a = road(0, 0), b = road(14, 0.6)
  check(shift(a, b).darker > MOST_DARKER && shift(b, a).darker === 0 && shift(b, a).lighter > 0, `the shift reads a frame that came out dark as darker (${(shift(a, b).darker * 100).toFixed(1)}%) and the way back as lighter only`)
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
    await page.goto(`${site.url}/sf/index.html?first=0&intro=0&boards=0&people=0&street=0&workers=1&pool=160&grid=8,8,8&levels=6${query}`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 180_000 })
    page.errors = errors
    return page
  }
  const settle = (page) => page.waitForFunction(() => { const e = globalThis.engine, s = e.world.stats; return s.wanted === 0 && s.stale === 0 && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0 }, null, { timeout: 90_000, polling: 250 }).catch(() => null)
  const shoot = async (page, at, name) => {
    // Refresh the height after the destination survey streams in.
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
    // The #1406 spline can hide the original risers even with terrace
    // lighting off. Expose the raw voxel road for the positive control.
    // Moving to the next site uploads its own survey, including on the flat.
    if (at !== LEVEL && name.endsWith('-before')) {
      await page.evaluate(words => globalThis.engine.march.roadField(new Float32Array(words).fill(-32768)), ROAD_WORDS)
    }
    await page.waitForTimeout(2500) // the shadows' filters and TAA settle over frames after the world stops changing
    const pose = await page.evaluate(() => { const p = globalThis.engine.pose; return [p.x, p.z] })
    if (Math.hypot(pose[0] - at.x, pose[1] - at.z) > 1) check(false, `${name}: the eye is at ${pose.map((v) => v.toFixed(1)).join(', ')}, not where it was sent`)
    // A camera can move while the arrival sequence still streams another
    // neighbourhood. A coarse fallback shows steps even on a refined road.
    const streamed = await page.evaluate(() => {
      const e = globalThis.engine, target = e.view().eyeFine
      return e.world.lastEye.every((cell, i) => Math.abs(cell - target[i]) < 2)
    })
    check(streamed, name + ' streams the camera position')
    // The DOM settings panel can cover the entire measurement strip.
    // Read the game canvas on a presented frame, before it is discarded.
    const png = await page.locator('canvas').first().evaluate(async canvas => {
      for (let frame = 0; frame < 10; frame++) {
        await new Promise(requestAnimationFrame)
        const data = canvas.toDataURL()
        if (data.length > 35000) return data.split(',')[1]
      }
      throw new Error('No rendered game frame')
    })
    const bytes = Buffer.from(png, 'base64')
    writeFileSync(join(shots, `${name}.png`), bytes)
    return decodePng(bytes)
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
      for (const strip of STRIPS) {
        const a = streakLines(old, strip), b = streakLines(now, strip)
        check(a.lines >= MIN_BEFORE, `${hill.id} ${strip.join(',')}: the shading before shows the terraces (${a.lines} lines, at least ${MIN_BEFORE}; light ${Math.round(a.light)}), so the strip measures them`)
        check(b.lines <= MOST_LINES, `${hill.id} ${strip.join(',')}: ${b.lines} lines across the sunlit road (at most ${MOST_LINES}; ${a.lines} before), light ${Math.round(b.light)}`)
      }
    }
    const { darker, lighter } = shift(frames[`${LEVEL.id}-before`], frames[`${LEVEL.id}-after`])
    check(darker <= MOST_DARKER, `${LEVEL.id}: a level street does not come out darker (${(darker * 100).toFixed(2)}% of the lower half darker by more than 12, at most ${MOST_DARKER * 100}%; ${(lighter * 100).toFixed(2)}% lighter)`)
    if (errors.length) check(false, `page errors: ${errors.slice(0, 3).join(' | ')}`)
  } finally {
    await browser.close()
    site.stop()
    back()
  }
  console.log(failures.length ? `\nFAILED: ${failures.length}` : '\nall ok')
  process.exit(failures.length ? 1 : 0)
}
