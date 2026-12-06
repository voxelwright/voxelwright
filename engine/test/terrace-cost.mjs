// What the terrace sun probe costs the march (#704): one build, two pages, `?terraceSun=0` (the shading before) against
// as it ships, measured turn about with the page's own `paced` at 1280 x 720, scale 1, at hill and level poses.
//
//   node test/terrace-cost.mjs [--dist dist-sf] [--rounds 6]
//
// It takes a GPU turn and counts a pair only when the fixed work (`quiet`) says the GPU was quiet beside it, so it
// belongs on a machine whose GPU is kept for timings. Prints, per pose, both medians, the median ratio and its range.
// The probe runs only on ground treads the sun maps call shaded, so a sunlit road should read 1.00 and a hill in
// shade the most.
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), rounds = Number(arg('rounds', '6'))
const PLACES = [
  ['Broadway uphill, 14:00 (sun up the hill)', { x: 52015, z: 66481.5, heading: -99.5, hour: 14 }],
  ['Broadway uphill, 16:00 (half in shade)', { x: 52015, z: 66481.5, heading: -99.5, hour: 16 }],
  ['Chestnut uphill, 14:00', { x: 51251.7, z: 65863.1, heading: -99.5, hour: 14 }],
  ['The Embarcadero, level, 14:00', { x: 53063.5, z: 66324.3, heading: -36, hour: 14 }],
]
const back = await turn()
const browser = await chromium.launch(CHROME)
const site = await plain(dist, '127.0.0.1')
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
const open = async (query) => {
  const page = await context.newPage()
  await page.goto(`${site.url}/sf/index.html?people=0&street=0${query}`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 180_000 })
  await page.evaluate(() => { const e = globalThis.engine; e.first?.engage(); e.scale = 1; e.resting = true })
  return page
}
const settle = (page) => page.waitForFunction(() => { const e = globalThis.engine, s = e.world.stats; return s.wanted === 0 && s.stale === 0 && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0 }, null, { timeout: 90_000, polling: 250 }).catch(() => null)
const place = (page, at) => page.evaluate(({ x, z, heading, hour }) => {
  const e = globalThis.engine
  if (e.me?.on) e.me.walk(false)
  e.resting = false
  if (e.hour !== hour) e.hour = hour
  Object.assign(e.pose, { x, y: e.ground(x, z) + 2.4, z, yaw: heading * Math.PI / 180, pitch: -3 * Math.PI / 180 })
  e.fov = 60
}, at)
const mid = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]
try {
  const pages = { off: await open('&terraceSun=0') }
  pages.on = await open('')
  const measure = (page) => page.evaluate(async () => {
    const e = globalThis.engine, quiet = [await e.quiet()], five = []
    for (let i = 0; i < 5; i++) five.push(await e.paced(3))
    quiet.push(await e.quiet())
    e.resting = true
    return { ms: five.sort((a, b) => a - b)[2], quiet: Math.max(...quiet) }
  })
  for (const [name, at] of PLACES) {
    for (const p of Object.values(pages)) {
      await place(p, at); await p.waitForTimeout(1500); await place(p, at); await settle(p); await place(p, at); await p.waitForTimeout(1000)
      await p.evaluate(() => { globalThis.engine.resting = true })
    }
    const rows = []
    for (let i = 0; i < rounds; i++) {
      const got = {}
      for (const w of (i % 2 ? ['on', 'off'] : ['off', 'on'])) { await pages[w].evaluate(() => { globalThis.engine.resting = false }); got[w] = await measure(pages[w]) }
      rows.push(got)
    }
    const ratios = rows.map((g) => g.on.ms / g.off.ms)
    console.log(`${name}: off ${mid(rows.map((g) => g.off.ms)).toFixed(2)} ms, on ${mid(rows.map((g) => g.on.ms)).toFixed(2)} ms, ratio ${mid(ratios).toFixed(3)} [${Math.min(...ratios).toFixed(3)}..${Math.max(...ratios).toFixed(3)}], the fixed work ${mid(rows.map((g) => Math.max(g.off.quiet, g.on.quiet))).toFixed(2)} ms`)
  }
} finally {
  await browser.close()
  site.stop()
  back()
}
