// The game draws no rooftop boards and the landing does (#1043, page/boards-gate.ts), read from a real page: the folder
// `node sf/build.mjs` writes (this checkout's page code over it, as test/sf-logos.mjs does), in Chrome with WebGPU.
//
//   node test/sf-boards-gate.mjs [--no-build] [--dist dist-sf [--built | --code <engine folder>]] [--landing <the landing's folder>]
//
// A page on the game's own address (no `?boards=`), in the first view and in the arrival that voxelwright.world opens on:
//   - draws no board and no plane (`engine.boards` stays null) and lays none of their cells (`world.done()` is empty), so
//     `boards()` (page/boards.ts) is never called: no shaders, letters, screens or banner plane are made. The module itself is still
//     fetched, because the first view's eggs import `canvasDragGuard` from it (eggs-first.ts): said, not held, until that moves;
//   - still lets a visitor in: a key ends the first view, and the arrival's map comes up.
// The same page with `?boards=1` draws them: records, a FREE ROAM sign whose box is on the picture, a plane, their cells in
// the world, and the board code asked for. With `--landing <folder>` (a landing bundle, sf/landing.mjs, served as a site would):
// the landing draws them with nothing asked, which is the one place that does.
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const given = arg('dist', 'dist-sf'), dist = isAbsolute(given) ? given : resolve(here, given)
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`nothing was read: ${join(dist, 'sf', 'index.html')} is missing (build SF: node sf/build.mjs --fast --out <dir>, and pass --dist <dir>)`); process.exit(1) }

const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { console.error(`stopped by ${signal}`); back(); process.exit(1) })
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })
const site = has('built') ? await plain(dist, '127.0.0.1') : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
console.log(`${has('built') ? 'the built folder as built' : `page code from ${site.code} (${site.commit})`} over ${dist}`)

// (A bundled page, `--built`, folds the modules into chunks whose names this does not know: it is read from sources only.)
const BUNDLED = has('built')
/** The board code a page asks for: the modules sf-boards.mjs counts, as sources or as the bundled page's chunks. */
const BOARD_CODE = /\/(page\/(boards|signs|screens|logos|neon|banner-fleet|banner-eggs)\.(js|ts)|assets\/(c-)?(boards|logos|screens|neon)-[^/]*\.js)$/
/** Opens the realm at `query` on `host`, waits for the park to be whole, and reads what was drawn. `quiet` is how long boards are given to come (they follow the first picture). */
const read = async (host, path, { quiet = 6000, options = { viewport: { width: 1280, height: 720 } } } = {}) => {
  const context = await browser.newContext(options), page = await context.newPage(), errors = [], requested = []
  page.on('pageerror', (e) => errors.push(e.message))
  // (What the page asks for is read off the page: the overlay server answers live modules without logging them.)
  page.on('request', (r) => requested.push(new URL(r.url()).pathname))
  await page.goto(`${host.url}${path}`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 300_000 })
  await page.waitForTimeout(quiet)
  const asked = BUNDLED ? [] : requested.filter((p) => BOARD_CODE.test(p))
  const seen = await page.evaluate(() => {
    const e = globalThis.engine, b = e.boards
    const way = b?.where('explore')
    return { boards: !!b, records: b?.records.length ?? 0, planes: b ? (b.planes ?? (b.plane ? [b.plane] : [])).length : 0, edits: e.world.done().length, way: way ? { x: way.x, y: way.y, wide: way.wide, high: way.high } : null, size: [innerWidth, innerHeight], engaged: e.first?.engaged ?? null, explore: !!e.explore, entry: !!e.entry }
  })
  return { page, context, errors, asked, requested, ...seen }
}

console.log('the game: a page with nothing asked in the first view')
{
  const g = await read(site, '/sf/index.html?arrival=0&first=1')
  check(!g.boards && g.records === 0 && g.planes === 0, `no boards and no plane are drawn (boards ${g.boards}, ${g.records} records, ${g.planes} planes)`)
  check(g.edits === 0, `none of their cells is in the world (${g.edits} edits)`)
  console.log(`  said: ${g.asked.length} board modules are fetched anyway (the eggs' import of boards.ts)`)
  check(!g.requested.some((p) => /boards-edit/.test(p)), 'and the editor\'s is not')
  check(g.engaged === false, 'the first view is up, to be ended by a key')
  await g.page.keyboard.press('KeyW')
  await g.page.waitForTimeout(800)
  check(await g.page.evaluate(() => globalThis.engine.first.engaged), 'with no board that leads in, a key ends the first view')
  check(!g.errors.length, `no page errors${g.errors.length ? ` (${g.errors.join('; ')})` : ''}`)
  await g.context.close()
}
console.log('the game: the arrival (what voxelwright.world opens on unless ?arrival=0)')
{
  const g = await read(site, '/sf/index.html')
  // (Its own edits are not boards': the arrival lays its car and the like.)
  check(!g.boards && g.planes === 0, `the arrival draws no boards (boards ${g.boards}, ${g.planes} planes)`)
  check(g.entry && g.explore, 'the way in is still made: the arrival\'s entry and its explore flow are there without a board')
  check(!g.requested.some((p) => /boards-edit/.test(p)), 'no editor is asked for')
  await g.context.close()
}
console.log('the same page asked for boards: ?boards=1')
{
  const g = await read(site, '/sf/index.html?arrival=0&first=1&boards=1')
  check(g.boards && g.records >= 5, `the boards are drawn (${g.records} records)`)
  check(g.planes >= 1, `and the banner plane (${g.planes})`)
  check(g.edits > 0, `their cells are laid in the world (${g.edits} edits)`)
  check(!!g.way && g.way.wide > 8 && g.way.high > 8 && g.way.x > -g.way.wide && g.way.y > -g.way.high && g.way.x < g.size[0] + g.way.wide && g.way.y < g.size[1] + g.way.high, `the FREE ROAM sign has a box on the picture (${g.way ? `${Math.round(g.way.x)},${Math.round(g.way.y)}, ${Math.round(g.way.wide)} x ${Math.round(g.way.high)}` : 'none'})`)
  check(BUNDLED || g.asked.length > 0, `the board code is asked for (${g.asked.length} modules)`)
  check(!g.errors.length, `no page errors${g.errors.length ? ` (${g.errors.join('; ')})` : ''}`)
  await g.context.close()
}
console.log('the game with ?boards=0 and the first view: nothing different')
{
  const g = await read(site, '/sf/index.html?arrival=0&first=1&boards=0', { quiet: 2000 })
  check(!g.boards && g.edits === 0, `still none (${g.edits} edits)`)
  await g.context.close()
}
site.stop?.()

const landing = arg('landing', '')
if (landing) {
  console.log('the landing: nothing asked')
  const folder = isAbsolute(landing) ? landing : resolve(here, landing), host = await plain(folder, '127.0.0.1')
  const l = await read(host, '/index.html', { quiet: 8000 })
  check(l.boards && l.records >= 5 && l.planes >= 1, `the landing draws its boards and plane (${l.records} records, ${l.planes} planes)`)
  await l.context.close()
  const off = await read(host, '/index.html?boards=0', { quiet: 3000 })
  check(!off.boards, 'and `?boards=0` takes them off it')
  await off.context.close()
  host.stop()
}

await browser.close()
back()
console.log(failures.length ? `FAILED: ${failures.length} check(s)` : 'sf-boards-gate: all passed')
process.exit(failures.length ? 1 : 0)
