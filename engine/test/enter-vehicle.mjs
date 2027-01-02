// Getting into a vehicle (#1277, page/hud-enter.ts). The phone showed a pill, "Tap · drive the ...", floating over any car
// within a few metres. Now: it is offered only within two metres of the body, whichever way the player looks (#3331;
// the key, the line and the walk along a row are played in games/voxels-world/test/get-in.test.ts); by touch as a steering-wheel key at the bottom right (placed and tapped in hud-thumb-keys.mjs); at a
// desk or with a pad as F or Triangle, with a small line at the top left until the player has done it once; and
// nothing floats over a car.
//
//   node test/enter-vehicle.mjs [--shots <dir>]
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { arg, here, serve } from './kit.mjs'
import { ENTER_REACH, enterBearing, enterRank } from '../page/hud-enter.ts'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

console.log('When it may be got into')
// A car 4.4 m long and 1.8 m wide at the origin, its front toward +x. Cells, ten to a metre.
const car = { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 22, halfWide: 9 }
const at = (x, z, lx, lz, c = car, y = 0) => enterRank([x, y, z], lx, lz, c)
check(ENTER_REACH >= 10 && ENTER_REACH <= 20, `the reach is between one and two metres (${ENTER_REACH / 10} m)`)
check(at(0, 19, 0, -1) === 10, `1 m from the door, looking at it: yes (${at(0, 19, 0, -1)})`)
check(at(0, 28, 0, -1) !== null, '1.9 m from the door, looking at it: yes')
check(at(0, 31, 0, -1) === null, '2.2 m from the door: no')
check(at(0, 54, 0, -1) === null, '4.5 m from the door (where the pill used to show): no')
check(at(0, 19, 1, 0) !== null, '1 m from the door, looking along it: yes')
check(at(0, 19, 0, 1) !== null, '1 m from the door, back turned: yes')
check(at(0, 19, 0, -1) < at(0, 19, 1, 0) && at(0, 19, 1, 0) < at(0, 19, 0, 1), 'one looked at comes before one at the side, and that before one behind')
const where = (lx, lz) => enterBearing([0, 0, 19], lx, lz, car)
check(where(0, -1) === 'ahead' && where(1, 0) === 'beside' && where(-1, 0) === 'beside' && where(0, 1) === 'behind', 'at the door it is ahead, at their side or behind them by where they look')
const turn = (deg, was) => enterBearing([0, 0, 19], Math.sin(deg * Math.PI / 180), -Math.cos(deg * Math.PI / 180), car, was)
check(turn(59) === 'ahead' && turn(63, 'ahead') === 'ahead' && turn(63, 'beside') === 'beside' && turn(67, 'ahead') === 'beside', 'nor does one that shakes where they come to face it')
check(turn(121) === 'behind' && turn(118, 'behind') === 'behind' && turn(118, 'beside') === 'beside' && turn(114, 'behind') === 'beside', 'a hand that shakes where it comes to be behind them changes nothing')
check(at(15, 19, -0.5, -0.87) !== null, 'by the front wing, looking back toward the door: yes')
check(at(37, 0, -1, 0) === 15, '1.5 m ahead of the bumper, looking at it: yes')
check(at(43, 0, -1, 0) === null, '2.1 m ahead of the bumper: no')
const turned = { ...car, fx: 0, fz: 1 }
check(at(19, 0, -1, 0, turned) === 10 && at(0, 19, 0, -1, turned) !== null && at(0, 45, 0, -1, turned) === null, 'a car turned a quarter is measured by its own length and width')
check(at(0, 19, 0, -1, car, 40) === null, 'on the floor above: no')
// Between two cars side by side, nearer one of them (#2359: beside the gold car in the showroom, F took its neighbour).
const other = { ...car, z: 43 }, pick = (z, lx, lz) => { const a = at(0, z, lx, lz), b = at(0, z, lx, lz, other); return a === null && b === null ? 'none' : b === null || (a !== null && a <= b) ? 'first' : 'other' }
check(pick(15, 0, -1) === 'first' && pick(15, 0, 1) === 'other', 'between two cars, 0.6 m from one and 1.9 m from the next: the one looked at')
const nose = { x: 32, y: 0, z: -14, fx: -0.97, fz: 0.26, halfLong: 29, halfWide: 11 }, over = { x: 24, y: 0, z: 22, fx: -1, fz: 0, halfLong: 24, halfWide: 10 }
const byNose = at(0, 0, 0.9, 0.436, nose), byOver = at(0, 0, 0.9, 0.436, over)
check(byNose !== null && byOver !== null && byOver < byNose, `a nose at the elbow does not take the place of the car that is faced (${byOver?.toFixed(1)} before ${byNose?.toFixed(1)})`)

console.log('\nNothing floats over a car')
const page = (name) => readFileSync(join(here, 'page', name), 'utf8')
const said = readdirSync(join(here, 'page'), { recursive: true }).filter((f) => /\.(ts|html)$/.test(f)).filter((f) => /['"`>][^'"`<\n]*tap to drive/i.test(page(f)))
check(said.length === 0, `no text on screen says "tap to drive" (${said.join(', ') || 'none'})`)
for (const name of ['living.ts', '../../kits/vehicles/living/controller.ts', '../../kits/open-world/street/traffic-system.ts', '../../kits/open-world/street/index.ts']) check(!/\.hud\.cue\(/.test(page(name)), `${name} puts no label in the world over a vehicle`)

const HARNESS = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { margin: 0; height: 100%; background: #46617a; }</style></head><body><div id="over"></div>
<script type="module">
  import { offerEnter, enteredVehicle } from '/page/hud-enter.ts'
  window.__offer = (on) => offerEnter('beside', on ? { verb: 'drive', name: 'Toro Furia', enter: () => {} } : null)
  window.__entered = enteredVehicle
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  console.log('\nAt a desk')
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } })
  const tab = await ctx.newPage()
  tab.on('pageerror', (e) => errors.push(String(e)))
  await tab.route('**/__enter__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  const open = async () => { await tab.goto(`${server.url}/__enter__`); await tab.waitForFunction(() => window.__ready === true) }
  const seen = () => tab.evaluate(() => {
    const hint = document.querySelector('.vw-enter-hint:not([hidden])'), key = document.querySelector('.vw-enter-key:not([hidden])')
    const b = hint?.getBoundingClientRect()
    return { hint: hint ? hint.textContent : null, box: b ? [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)] : null, key: !!key }
  })
  await open()
  let s = await seen()
  check(!s.hint && !s.key, 'away from any car nothing is shown')
  await tab.evaluate(() => window.__offer(true))
  s = await seen()
  check(s.hint === 'FDrive the Toro Furia' && !s.key, `beside one, the first time, a line names F (${JSON.stringify(s)})`)
  check(!!s.box && s.box[2] < 1920 / 3 && s.box[3] < 1080 / 4, `the line is at the top left (${JSON.stringify(s.box)})`)
  if (shots) await tab.screenshot({ path: `${shots}/desk-hint.png` })
  await tab.evaluate(() => { document.documentElement.dataset.input = 'pad' })
  await tab.waitForFunction(() => document.querySelector('.vw-enter-hint kbd')?.textContent !== 'F', null, { timeout: 2000 }).catch(() => {})
  s = await seen()
  check(s.hint === '△ / YDrive the Toro Furia', `with a pad it names Triangle (${s.hint})`)
  await tab.evaluate(() => window.__offer(false))
  check(!(await seen()).hint, 'walking away takes it down')
  await tab.evaluate(() => { window.__offer(true); window.__entered() })
  check(!(await seen()).hint, 'once the player has got in it is taken down')
  await tab.evaluate(() => { window.__offer(false); window.__offer(true) })
  check(!(await seen()).hint, 'and is not said again beside the next car')
  await tab.waitForTimeout(1500)
  await open()
  await tab.evaluate(() => window.__offer(true))
  check(!(await seen()).hint, 'nor on the next visit')
  await ctx.close()
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
