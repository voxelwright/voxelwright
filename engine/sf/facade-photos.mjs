// Photographs streets in the real game, from a built San Francisco folder: for judging how buildings look beside each other
// and beside the same camera in another build (#2580). facade-bench.mjs is the quick way (no page, no card); this is the proof.
//
//   node engine/heavy.mjs submit gpu --label facade-photos --vram 5000 --ram 6000 -- \
//     node engine/sf/facade-photos.mjs --dist <built city> --out <folder> --places places.json [--hour 15] [--size 1600x900] [--preset ultra] [--query walls=0]
//
// places.json: [{ "name": "mission", "at": [x, z], "yaw": 192, "pitch": 6, "eye": 1.7, "fov": 62, "hour": 15 }], in metres of the
// world and degrees (0 north, 90 east), the cameras of facade-bench.mjs. A place's own hour wins over --hour, and `up`, a
// height of the world in metres, over `eye`, one over the ground: for the rooms of a house. `rain` is 0 to 1. Each line it prints says
// how many megabytes the world's trees are there.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { plain } from '../player/serve.mjs'
import { CHROME, launchChrome, shotBuffer, turn } from '../test/kit.mjs'
import { mirrorPage } from '../test/lib/mirror.mjs'

const { values: opt } = parseArgs({ options: {
  dist: { type: 'string' }, out: { type: 'string' }, places: { type: 'string' },
  hour: { type: 'string', default: '15' }, size: { type: 'string', default: '1600x900' }, preset: { type: 'string', default: 'ultra' }, query: { type: 'string', default: '' },
} })
for (const key of ['dist', 'out', 'places']) if (!opt[key]) { console.error(`facade-photos: --${key} is missing`); process.exit(2) }
const out = resolve(opt.out), places = JSON.parse(readFileSync(resolve(opt.places), 'utf8')), rad = Math.PI / 180
const [width, height] = opt.size.split('x').map(Number)
mkdirSync(out, { recursive: true })

const giveBack = await turn()
const site = await plain(resolve(opt.dist), '127.0.0.1')
const browser = await launchChrome(CHROME)
let failed = 0
try {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  await mirrorPage(context)
  await context.addInitScript((preset) => { try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: preset, autoDetect: false })) } catch { /* detected */ } }, opt.preset)
  const page = await context.newPage()
  page.on('pageerror', (e) => { failed++; console.log('page error:', e.message.slice(0, 300)) })
  const first = places[0]
  await page.goto(`${site.url}/sf/index.html?${new URLSearchParams({ at: `${first.at[0]},120,${first.at[1]}`, look: `${first.yaw},0`, first: '0', arrival: '0', intro: '0', street: '0', people: '0', hour: String(first.hour ?? opt.hour), rain: '0' })}${opt.query && `&${opt.query}`}`)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || globalThis.engine?.seen?.whole > 0, null, { timeout: 240_000 })
  await page.evaluate(() => globalThis.engine.first?.engage())
  await page.addStyleTag({ content: 'body > *:not(canvas) { visibility: hidden !important }' })
  for (const p of places) {
    const at = { x: p.at[0], z: p.at[1], yaw: p.yaw * rad, pitch: (p.pitch ?? 6) * rad }, hour = Number(p.hour ?? opt.hour)
    const stand = () => page.evaluate(({ at, up, eye, fov, hour, rain }) => {
      const e = globalThis.engine
      e.hour = hour; e.rain = rain; e.fog = 0; e.fov = fov
      Object.assign(e.pose, at, { y: up ?? (e.ground(at.x, at.z) || 0) + eye })
    }, { at, up: p.up, eye: p.eye ?? 1.7, fov: p.fov ?? 62, hour, rain: p.rain ?? 0 })
    await stand()
    // The ground under the camera is only known once its place is in: stand again when the world has settled.
    for (let i = 0; i < 2; i++) {
      await page.waitForTimeout(1500)
      await page.waitForFunction(() => { const s = engine.world.stats; return s.wanted === 0 && s.stale === 0 && engine.march.sun.undrawn === 0 && engine.march.sun.spoiled === 0 }, null, { timeout: 60_000, polling: 250 }).catch(() => console.log(`${p.name}: not settled in a minute`))
      await stand()
    }
    await page.waitForTimeout(3500)
    writeFileSync(join(out, `${p.name}.png`), await shotBuffer(page, { requireCanvas: true }))
    console.log(p.name, JSON.stringify(await page.evaluate(() => ({ hour: engine.hour, y: Math.round(engine.pose.y * 10) / 10, trees: Math.round(engine.world.stats.poolUsed / 262144) }))))
  }
} catch (e) { failed++; console.error(e.stack) } finally {
  await browser.close().catch(() => {}); site.close?.(); giveBack?.()
}
process.exit(failed ? 1 : 0)
