// The postcards loader's cards (#710, page/loading.html `postcards`): the city at its best angles, painted by the
// engine in its own looks, for the loader to pan slowly across and dissolve boldly one into the next. Each card is a
// view (an eye, an hour, a sky and a look theme) chosen where the engine is at its best: the long views, the water,
// the hills against the light, the city's lights at night, where the cells read as a painting rather than as blocks.
//
// Each is taken twice as wide as the screen it is for is likely to be, with every pixel marched (`?scale=1`), once
// the world has settled and the picture has gathered (the temporal passes need a few dozen frames at rest), then
// scaled down with Lanczos and written as WebP. One card serves both framings: a window wider than tall sees most of
// it and pans across; an upright phone sees a slice of it and pans along it, each by its own pan.
//
//   node sf/loading-postcards.mjs [--no-build] [--dist dist-sf] [--only <id>] [--keep DIR]
//
// Writes sf/loaders/card-<id>.webp and sf/loaders/postcards.json: each card's file, size and pans, and the release
// they were taken from. sf/build.mjs writes each beside the page under a name of its bytes. Needs ffmpeg with libwebp.
// Run it again when the city's look changes (a new pin, the sky, the looks).
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from '../test/kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = join(here, arg('dist', 'dist-sf'))
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const ffmpeg = (args) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr}`) }
const out = join(here, 'sf/loaders')
mkdirSync(out, { recursive: true })

/** Each card's size, and how much larger it is taken. */
const SIZE = [2400, 1200], OVER = 1.5

/**
 * The cards, in the order they are shown. `eye` is [x, y, z, yaw, pitch, fov] in metres and degrees (yaw clockwise
 * from north, z counted south, the fov top to bottom of the 2:1 card), `hour` the time of day, `sky` the weather, `fog`
 * and `rain` how much, `look` the look theme. `pan` is, for each framing, where the pan starts and ends: [x, y, zoom]
 * with x and y the point held at the window's middle as shares of the card's width and height, zoom over what just
 * covers the window.
 */
const CARDS = [
  { id: 'bridge', title: 'The Golden Gate from the shore at golden hour', eye: [46231.4, 65, 65379.7, -22.3, 3.5, 40], hour: 18.6, sky: 'clear', fog: 0.25, rain: 0, look: 'ghibli', pan: { wide: [[0.42, 0.5, 1.04], [0.56, 0.48, 1.12]], upright: [[0.36, 0.5, 1], [0.6, 0.5, 1.04]] } },
  { id: 'skyline', title: 'Downtown over the water at dusk', eye: [53630, 260, 68020, -37.9, -6.4, 40], hour: 19.2, sky: 'clear', fog: 0.1, rain: 0, look: 'ghibli', pan: { wide: [[0.5, 0.5, 1.12], [0.5, 0.48, 1.02]], upright: [[0.42, 0.5, 1.02], [0.58, 0.5, 1.02]] } },
  { id: 'ladies', title: 'Alamo Square with the skyline behind', eye: [49885, 77, 68858, 90.0, -4.8, 36], hour: 17.8, sky: 'clear', fog: 0, rain: 0, look: 'ghibli', pan: { wide: [[0.58, 0.5, 1.02], [0.44, 0.5, 1.1]], upright: [[0.62, 0.5, 1], [0.4, 0.5, 1.04]] } },
  { id: 'chinatown', title: 'Grant Avenue at night in the rain', eye: [52311.9, 19.2, 66825.3, -9, -2, 52], hour: 22, sky: 'rain', fog: 0.1, rain: 0.9, look: 'natural', pan: { wide: [[0.5, 0.52, 1.02], [0.5, 0.48, 1.12]], upright: [[0.5, 0.5, 1], [0.5, 0.46, 1.06]] } },
  { id: 'baybridge', title: 'The Bay Bridge lit at night', eye: [54864, 58, 67084, -7.6, 1.6, 40], hour: 21, sky: 'clear', fog: 0.05, rain: 0, look: 'natural', pan: { wide: [[0.4, 0.5, 1.08], [0.58, 0.5, 1.02]], upright: [[0.34, 0.5, 1], [0.62, 0.5, 1.02]] } },
  { id: 'crest', title: 'Russian Hill falling away to the bay in the morning fog', eye: [51187.7, 86.4, 66013.2, -15, -3, 40], hour: 8, sky: 'fog', fog: 0.45, rain: 0, look: 'ghibli', pan: { wide: [[0.5, 0.42, 1.02], [0.5, 0.56, 1.1]], upright: [[0.44, 0.5, 1], [0.56, 0.5, 1.04]] } },
]

const keep = arg('keep', null), only = arg('only', null)
const site = await plain(dist, '127.0.0.1', 0, {}), back = await turn(), browser = await chromium.launch(CHROME)
const work = mkdtempSync(join(tmpdir(), 'postcards-'))
const file = join(here, 'sf/loaders/postcards.json'), before = (() => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return { cards: [] } } })()
const made = new Map(before.cards.map((c) => [c.id, c]))
try {
  const [W, H] = SIZE.map((n) => Math.round(n * OVER))
  const page = await browser.newPage({ viewport: { width: W, height: H } })
  page.on('pageerror', (e) => console.error(`  page: ${e.message}`))
  await page.goto(`${site.url}/sf/index.html?scale=1&sound=0&loader=fog`)
  await page.waitForFunction(() => globalThis.engine?.explore && globalThis.engine.seen?.whole > 0, null, { timeout: 300_000 })
  await page.evaluate(() => globalThis.engine.explore.go())
  await page.waitForFunction(() => globalThis.engine.explore.state === 'in', null, { timeout: 120_000 })
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
  for (const card of CARDS) {
    if (only && card.id !== only) continue
    const [x, y, z, yaw, pitch, fov] = card.eye
    // Flying (the walker would hold the eye), no one about (a passer-by in the foreground is a smear at this size).
    await page.evaluate(({ x, y, z, yaw, pitch, fov, card }) => {
      const e = globalThis.engine
      if (e.me?.on) e.me.walk(false)
      e.off.add('people')
      Object.assign(e.pose, { x, y, z, yaw: (yaw * Math.PI) / 180, pitch: (pitch * Math.PI) / 180 })
      e.fov = fov
      e.realmControls?.sky?.set?.(card.sky)
      e.hour = card.hour; e.fog = card.fog; e.rain = card.rain
      e.pillars?.setLookTheme?.(card.look)
    }, { x, y, z, yaw, pitch, fov, card })
    await page.waitForFunction(() => { const e = globalThis.engine, s = e.world?.stats; return !e.settling && s?.wanted === 0 && s?.stale === 0 && s?.ready > 0 && e.far?.whole }, null, { timeout: 180_000 }).catch(() => console.log(`  ${card.id}: not settled in 180 s, taken as it is`))
    // (The picture gathers over its frames at rest: the temporal passes, the far city, the lights.)
    await page.waitForTimeout(5000)
    const png = join(work, `${card.id}.png`)
    await page.screenshot({ path: png })
    const name = `card-${card.id}.webp`
    ffmpeg(['-i', png, '-vf', `scale=${SIZE[0]}:${SIZE[1]}:flags=lanczos`, '-c:v', 'libwebp', '-quality', arg('quality', '74'), '-compression_level', '6', join(out, name)])
    if (keep) { mkdirSync(keep, { recursive: true }); spawnSync('cp', [png, keep]) }
    made.set(card.id, { id: card.id, title: card.title, file: name, size: SIZE, pan: card.pan })
    console.log(`  ${card.id}: ${Math.round(statSync(join(out, name)).size / 1024)} KB`)
  }
  await page.close()
  const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  // (In the order above, whatever was taken this time.)
  const cards = CARDS.map((c) => made.get(c.id)).filter(Boolean)
  writeFileSync(file, `${JSON.stringify({ release: pointer.release, cards }, null, 2)}\n`)
} finally {
  await browser.close()
  back()
  site.stop()
  rmSync(work, { recursive: true, force: true })
}
