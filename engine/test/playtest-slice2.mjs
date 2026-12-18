// Gameplay Slice 2 (#1924): a minute or two of real play in San Francisco at night, recorded frame by frame and
// judged. On foot to a car, a fast drive along Post Street to a walk-in shop, out, a sprint and a jump, in through the
// shop's door, a look round, and back out to the street.
//
//   node test/playtest-slice2.mjs [--dist folder] [--built] [--code checkout] [--url page] [--prefs auto|min|med|high|ultra]
//                                 [--profile desktop|desktop-ultrawide] [--seconds drive,inside] [--hour 22]
//                                 [--out folder] [--wait seconds] [--headed]
//
// `--seconds`: the most the drive may take, and how long the player stays in the shop. It writes `summary.md`,
// `result.json`, `motion.json` (the probe's rows, the runner's marks and phases, and `walkin`, its own samples of the
// walk-in shop) and `report.json` to `--out`. The checks are playtest-slice2-lib.mjs's. Exit: 0 pass, 1 fail,
// 3 not judged (nothing to judge, or the GPU was shared).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { storefrontId } from '../page/storefront-layout.ts'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'
import { bootFailure } from './play-census.mjs'
import { PROFILES } from './play-gate.mjs'
import { buildPlayGateUrl } from './play-verdict.mjs'
import { exitCodeOf, withColdDraws } from './playtest-action-slice-lib.mjs'
import { analyzeSlice2, markdownSlice2 } from './playtest-slice2-lib.mjs'
import { inPage } from './playtest-slice2-page.mjs'

/** Post Street eastward from Divisadero (cells), Action Slice 1's street: clear of walls as far as the shop. */
const ROUTE = { from: [497011, 679075], to: [526506, 674170] }
/** A restaurant of the catalogue (bay/places.json: 1161 Post St), 1.3 km along the route, on its right. Its walk-in
 *  room was fitted and walked through on the released tiles. The page's own placement is what the runner follows. */
const SHOP = { n: 'Yamasho', x: 50990.6, z: 67701.7, nx: -0.154, nz: -0.988 }

const notJudged = (why) => { console.error(`FAILED: nothing was judged\n  ${why}`); process.exit(3) }
const prefs = arg('prefs', 'auto'), profile = arg('profile', 'desktop')
if (!PROFILES[profile]) notJudged(`--profile is one of ${Object.keys(PROFILES).join(', ')}`)
if (!['auto', 'min', 'med', 'high', 'ultra'].includes(prefs)) notJudged('--prefs is auto, min, med, high or ultra')
const [driveS, insideS] = arg('seconds', '75,6').split(',').map(Number)
if (![driveS, insideS].every((s) => s > 0)) notJudged('--seconds is two numbers of seconds: drive,inside')
const out = resolve(arg('out', join(tmpdir(), 'voxelwright-playtest-slice2')))

async function serveSite() {
  const url = arg('url', '')
  if (url) return { address: url, what: `deployed: ${url}`, stop: () => {} }
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) notJudged(`${join(dist, 'sf', 'index.html')} is missing: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist <dir>`)
  const served = has('built')
    ? await (await import('../player/serve.mjs')).plain(dist, '127.0.0.1', 0)
    : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
  let head = 'unknown'
  try { head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: resolve(arg('code', here)), encoding: 'utf8' }).trim() } catch { /* not a checkout */ }
  return { ...served, address: `${served.url}/sf/index.html`, what: has('built') ? `the built folder ${dist}` : `this checkout (${head}) over ${dist}` }
}

// ---------------------------------------------------------------------------------------------------------------

const site = await serveSite()
const giveBack = await turn()
const giveQuiet = await quiet({ within: Number(arg('wait', '600')) * 1000 })
const peers = () => holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} (${h.what})`)
const peersSeen = new Set(peers())
let code = 3, browser
try {
  browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  const context = await browser.newContext({ ...PROFILES[profile], bypassCSP: true })
  if (prefs !== 'auto') {
    await context.addInitScript((tier) => {
      try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* no storage: the page detects */ }
    }, prefs)
  }
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 300)); console.log(`  page error: ${e.message.slice(0, 200)}`) })
  const address = buildPlayGateUrl(site.address, { stand: true, hour: arg('hour', '22'), query: 'motion=1&motion-frames=36000' })
  await page.goto(address.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.pipelines?.loaderDismissed !== false && (globalThis.engine.explore || globalThis.engine.alive?.riding || globalThis.engine.me?.feet)), null, { timeout: 300_000 })
  const failure = await page.evaluate(bootFailure)
  if (failure !== null) throw new Error(`the realm failed as it started: ${failure}`)
  if (!(await page.evaluate(() => Boolean(globalThis.__motion)))) throw new Error('the page has no motion probe (?motion=1): it is an older build')
  if (await page.evaluate(() => Boolean(globalThis.engine?.explore))) {
    await page.evaluate(() => void globalThis.engine.explore.go())
    await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 })
  }
  await page.waitForFunction(() => Boolean(globalThis.engine.walkIn), null, { timeout: 120_000 })
  const device = await page.evaluate(() => ({ preset: globalThis.engine.graphics?.preset ?? null, window: [innerWidth, innerHeight], build: globalThis.engine.build ?? null, hour: globalThis.engine.hour ?? null }))
  if (prefs !== 'auto' && device.preset !== prefs) throw new Error(`the page runs ${device.preset}, not the ${prefs} it was given`)
  console.log(`in the city (${site.what}): ${JSON.stringify(device)}`)
  // (Said now, before a minute of play is spent: by day nothing here is judged as a night drive.)
  if (!(device.hour >= 20 || device.hour <= 5)) throw new Error(`the page's hour is ${device.hour}, not night: give --hour between 20 and 5`)
  await page.evaluate(inPage, { route: ROUTE, shop: { ...SHOP, id: storefrontId(SHOP) } })
  const call = (name, ...args) => page.evaluate(([n, a]) => globalThis.__slice[n](...a), [name, args])
  const set = await call('setUp')
  if (set.why) throw new Error(set.why)

  // Recorded from here.
  const lateBefore = await page.evaluate(() => globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null)
  const startedAt = Date.now()
  // (The rows' clock against the wall's, so that the recorder's anomalies can be placed among them.)
  const clockOffset = await page.evaluate(() => Date.now() - performance.now())
  await page.evaluate(() => globalThis.__motion.reset())
  await call('record', true)
  const did = { shop: SHOP.n, shopId: storefrontId(SHOP) }
  const phase = async (name) => { await call('phase', name); console.log(`  ${name}`) }

  await phase('on-foot')
  did.walk = await call('walkToCar')
  for (let tries = 0; tries < 3 && !(await call('riding')); tries++) {
    await call('mountMark', 'mount')
    await page.keyboard.press('KeyF', { delay: 100 })
    if (!(await call('entered'))) await call('walkToCar', 1500)
  }
  did.mount = (await call('riding')) ? 'F' : 'engine'
  if (did.mount === 'engine') await call('mountAnyway')
  await page.waitForTimeout(1500)

  await phase('night-drive')
  did.drive = await call('nightDrive', driveS * 1000)
  await phase('dismount')
  // (Stopped first, as a player would: the brake, then F.)
  await page.evaluate(async () => {
    globalThis.engine.input.hold('Space', true)
    for (let i = 0; i < 60 && Math.abs(globalThis.engine.alive.telemetry?.kmh ?? 0) > 8; i++) await new Promise((r) => setTimeout(r, 100))
    globalThis.engine.input.hold('Space', false)
  })
  await call('mountMark', 'dismount')
  await page.keyboard.press('KeyF', { delay: 100 })
  await page.waitForTimeout(1200)
  did.dismount = (await call('riding')) ? 'engine' : 'F'
  if (did.dismount === 'engine') await page.evaluate(() => globalThis.engine.alive.mount(null))
  await page.waitForTimeout(800)
  await phase('sprint-jump')
  did.sprintJump = await call('sprintJump')
  await phase('approach')
  did.approach = await call('approach')
  await phase('storefront')
  did.visit = await call('visit', insideS * 1000)
  if (did.visit.moved) {
    // Once more, so that the doorway is still recorded. The analyzer reads the move from the track and does not count
    // the run as played.
    console.log(`  moved ${did.visit.offDoorM} m off the door: walking back`)
    did.firstVisit = did.visit
    await page.waitForTimeout(5000)
    await phase('approach')
    did.approach = await call('approach')
    await phase('storefront')
    did.visit = await call('visit', insideS * 1000)
  }
  await phase(null)
  await call('record', false)
  const lateAfter = await page.evaluate(() => globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null)

  // (The report first: the dump holds the page's thread long enough to be told as a stall.)
  const report = await page.evaluate(async () => (await globalThis.engine.recorder?.report('Gameplay Slice 2 playtest', { screenshot: false, submit: false }))?.payload ?? null)
  const got = await page.evaluate(async () => {
    // Two more frames: a stall of play still out at the end has its row (`upTo`).
    await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)))
    return { dump: globalThis.__motion.dump(), marks: globalThis.__slice.marks, phases: globalThis.__slice.phases, notes: globalThis.__slice.notes, track: globalThis.__slice.track }
  })
  const anomalies = report?.anomalies?.filter((a) => Date.parse(a.at) >= startedAt).map((a) => ({ ...a, atMs: Date.parse(a.at) - clockOffset }))
  const lateCompiles = lateBefore === null || lateAfter === null ? null : lateAfter - lateBefore
  // (The probe records on while the report is read: play ended with the last phase.)
  const endMs = got.phases.at(-1)?.to
  const result = withColdDraws(analyzeSlice2({ dump: got.dump, marks: got.marks, phases: got.phases, track: got.track, pageErrors, lateCompiles, anomalies, did, endMs }), report)
  for (const p of peers()) peersSeen.add(p)
  if (peersSeen.size) result.verdict = 'INCOMPLETE'
  const meta = { page: site.what, profile, prefs, device, seconds: { drive: driveS, inside: insideS }, did, notes: got.notes, ...(peersSeen.size ? { void: `the GPU was shared with ${[...peersSeen].join(', ')}` } : {}) }

  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'motion.json'), JSON.stringify({ ...got.dump, marks: got.marks, phases: got.phases, walkin: got.track, endMs }))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report))
  writeFileSync(join(out, 'result.json'), JSON.stringify({ meta, ...result }, null, 2))
  writeFileSync(join(out, 'summary.md'), markdownSlice2(result, meta))
  console.log(markdownSlice2(result, meta))
  console.log(`written to ${out}`)
  code = exitCodeOf(result.verdict)
} catch (error) {
  console.error(`FAILED: nothing was judged\n  ${error.stack ?? error.message}`)
} finally {
  await browser?.close().catch(() => {})
  giveQuiet()
  giveBack()
  site.stop?.()
}
process.exit(code)
