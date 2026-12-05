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
//   node sf/loading-postcards.mjs [--no-build] [--dist dist-sf] [--only <id,id>] [--keep DIR]
//
// Writes sf/loaders/card-<id>.webp and sf/loaders/postcards.json: each card's file, size and pans, and the release
// they were taken from. sf/build.mjs writes each beside the page under a name of its bytes. Needs ffmpeg with libwebp.
// Run it again when the city's look changes (a new pin, the sky, the looks).
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from '../test/kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const ffmpeg = (args) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr}`) }
const out = join(here, 'sf/loaders')
mkdirSync(out, { recursive: true })

/** Each card's size, and how much larger it is taken. */
const SIZE = [2400, 1200], OVER = 1.25

/**
 * The cards, in the order they are shown. `eye` is [x, y, z, yaw, pitch, fov] in metres and degrees (yaw clockwise
 * from north, z counted south, the fov top to bottom of the 2:1 card), `hour` the time of day, `sky` the weather, `fog`
 * and `rain` how much, `look` the look theme. `pan` is, for each framing, where the pan starts and ends: [x, y, zoom]
 * with x and y the point held at the window's middle as shares of the card's width and height, zoom over what just
 * covers the window.
 */
// (Not yet: views from Twin Peaks. Towards downtown the Bay ends in the world's edge, the sky's ground in a brown
// band where the East Bay should be; towards the Golden Gate, Marin is coarse and the lidar's trees melted.)
const CARDS = [
  { id: 'ladies', title: 'Alamo Square with the skyline behind, at sunset', eye: [49885, 77, 68858, 90.0, -4.8, 36], hour: 17.8, sky: 'clear', fog: 0, rain: 0, look: 'ghibli', pan: { wide: [[0.58, 0.5, 1.02], [0.44, 0.5, 1.1]], upright: [[0.62, 0.5, 1], [0.4, 0.5, 1.04]] } },
  { id: 'dusk', title: 'Downtown at dusk, its windows lit under a red sky', eye: [53630, 260, 68020, -37.9, -6.4, 36], hour: 18.15, sky: 'clear', fog: 0.05, rain: 0, look: 'natural', pan: { wide: [[0.5, 0.52, 1.02], [0.5, 0.5, 1.12]], upright: [[0.46, 0.5, 1], [0.54, 0.5, 1.06]] } },
  { id: 'bridge', title: 'The Golden Gate from Crissy Field before sunset', eye: [47600, 25, 65150, -78, 2, 30], hour: 17.6, sky: 'clear', fog: 0, rain: 0, look: 'natural', pan: { wide: [[0.46, 0.52, 1.02], [0.56, 0.5, 1.12]], upright: [[0.5, 0.5, 1], [0.6, 0.5, 1.04]] } },
  { id: 'neon', title: 'Downtown by night in the Retrowave look', eye: [53630, 260, 68020, -37.9, -6.4, 36], hour: 20.5, sky: 'clear', fog: 0.05, rain: 0, look: 'retrowave', pan: { wide: [[0.5, 0.5, 1.12], [0.5, 0.48, 1.02]], upright: [[0.54, 0.5, 1.02], [0.46, 0.5, 1.02]] } },
]

const keep = arg('keep', null), only = arg('only', null)?.split(',')
const site = await plain(dist, '127.0.0.1', 0, {}), back = await turn(), browser = await chromium.launch(CHROME)
const work = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'postcards-'))
const file = join(here, 'sf/loaders/postcards.json'), before = (() => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return { cards: [] } } })()
const made = new Map(before.cards.map((c) => [c.id, c]))
try {
  const [W, H] = SIZE.map((n) => Math.round(n * OVER))
  const page = await browser.newPage({ viewport: { width: W, height: H } })
  page.on('pageerror', (e) => console.error(`  page: ${e.message}`))
  // (Straight into the realm, without the first view, and without the boards: a logo or the PLAY sign over a
  // postcard is the game's furniture, not the city.)
  await page.goto(`${site.url}/sf/index.html?scale=1&sound=0&loader=fog&first=0&boards=0`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 300_000 })
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
  for (const card of CARDS) {
    if (only && !only.includes(card.id)) continue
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
