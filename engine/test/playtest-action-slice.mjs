// Action Slice 1 (#1924): a minute or two of real play in San Francisco, recorded frame by frame and judged.
// On foot to a car, a steady drive, fast into traffic and a building, out, and rockets into cars and walls.
//
//   node test/playtest-action-slice.mjs [--dist folder] [--built] [--code checkout] [--url page] [--prefs auto|min|med|high|ultra]
//                                       [--profile desktop|desktop-ultrawide] [--seconds cruise,crash,rockets] [--hour 12.5]
//                                       [--out folder] [--wait seconds] [--headed]
//
// It keeps the motion probe's rows (page/pace-probe.ts, `?motion=1`) and the flight recorder's report, as a player's
// bug report would carry it, and writes `summary.md`, `result.json`, `motion.json` and `report.json` to `--out`.
// The checks are playtest-action-slice-lib.mjs's. Exit: 0 pass, 1 fail, 3 not judged (nothing to judge, or the GPU
// was shared).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'
import { bootFailure } from './play-census.mjs'
import { PROFILES } from './play-gate.mjs'
import { buildPlayGateUrl } from './play-verdict.mjs'
import { analyze, exitCodeOf, markdown, withColdDraws } from './playtest-action-slice-lib.mjs'
import { inPage } from './playtest-action-slice-page.mjs'

/** Geary Boulevard and O'Farrell Street eastward from Divisadero (cells), drive-smooth.mjs's street. */
const ROUTE = { from: [497011, 679075], to: [526506, 674170] }

const notJudged = (why) => { console.error(`FAILED: nothing was judged\n  ${why}`); process.exit(3) }
const prefs = arg('prefs', 'auto'), profile = arg('profile', 'desktop')
if (!PROFILES[profile]) notJudged(`--profile is one of ${Object.keys(PROFILES).join(', ')}`)
if (!['auto', 'min', 'med', 'high', 'ultra'].includes(prefs)) notJudged('--prefs is auto, min, med, high or ultra')
const [cruiseS, crashS, rocketS] = arg('seconds', '15,25,25').split(',').map(Number)
if (![cruiseS, crashS, rocketS].every((s) => s > 0)) notJudged('--seconds is three numbers of seconds: cruise,crash,rockets')
const out = resolve(arg('out', join(tmpdir(), 'voxelwright-playtest')))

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
  const address = buildPlayGateUrl(site.address, { stand: true, hour: arg('hour', '12.5'), query: 'motion=1' })
  await page.goto(address.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.pipelines?.loaderDismissed !== false && (globalThis.engine.explore || globalThis.engine.alive?.riding || globalThis.engine.me?.feet)), null, { timeout: 300_000 })
  const failure = await page.evaluate(bootFailure)
  if (failure !== null) throw new Error(`the realm failed as it started: ${failure}`)
  if (!(await page.evaluate(() => Boolean(globalThis.__motion)))) throw new Error('the page has no motion probe (?motion=1): it is an older build')
  if (await page.evaluate(() => Boolean(globalThis.engine?.explore))) {
    await page.evaluate(() => void globalThis.engine.explore.go())
    await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 })
  }
  const device = await page.evaluate(() => ({ preset: globalThis.engine.graphics?.preset ?? null, window: [innerWidth, innerHeight], build: globalThis.engine.build ?? null }))
  if (prefs !== 'auto' && device.preset !== prefs) throw new Error(`the page runs ${device.preset}, not the ${prefs} it was given`)
  console.log(`in the city (${site.what}): ${JSON.stringify(device)}`)
  await page.evaluate(inPage, ROUTE)
  const call = (name, ...args) => page.evaluate(([n, a]) => globalThis.__slice[n](...a), [name, args])
  const set = await call('setUp')
  if (set.why) throw new Error(set.why)

  // Recorded from here.
  const lateBefore = await page.evaluate(() => globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null)
  const startedAt = Date.now()
  // (The rows' clock against the wall's, so that the recorder's anomalies can be placed among them.)
  const clockOffset = await page.evaluate(() => Date.now() - performance.now())
  const blasts = () => page.evaluate(() => globalThis.engine.recorder?.summary?.().blasts ?? null)
  const blastsBefore = await blasts()
  await page.evaluate(() => globalThis.__motion.reset())
  const did = {}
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

  await phase('cruise')
  did.cruise = await call('cruise', cruiseS * 1000)
  await phase('crash')
  did.crash = await call('crash', crashS * 1000)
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
  await phase('rockets')
  did.rockets = await call('rockets', rocketS * 1000)
  await phase(null)
  const lateAfter = await page.evaluate(() => globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null)
  const blastsAfter = await blasts()
  did.blasts = blastsBefore === null || blastsAfter === null ? null : blastsAfter - blastsBefore

  // (The report first: the dump holds the page's thread long enough to be told as a stall.)
  const report = await page.evaluate(async () => (await globalThis.engine.recorder?.report('Action Slice 1 playtest', { screenshot: false, submit: false }))?.payload ?? null)
  const got = await page.evaluate(async () => {
    // Two more frames: a stall of play still out at the end has its row (`upTo`).
    await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)))
    return { dump: globalThis.__motion.dump(), marks: globalThis.__slice.marks, phases: globalThis.__slice.phases, notes: globalThis.__slice.notes }
  })
  const anomalies = report?.anomalies?.filter((a) => Date.parse(a.at) >= startedAt).map((a) => ({ ...a, atMs: Date.parse(a.at) - clockOffset }))
  const lateCompiles = lateBefore === null || lateAfter === null ? null : lateAfter - lateBefore
  // (The probe records on while the report is read: play ended with the last phase.)
  const endMs = got.phases.at(-1)?.to
  const result = withColdDraws(analyze({ dump: got.dump, marks: got.marks, phases: got.phases, pageErrors, lateCompiles, anomalies, did, endMs }), report)
  for (const p of peers()) peersSeen.add(p)
  if (peersSeen.size) result.verdict = 'INCOMPLETE'
  const meta = { page: site.what, profile, prefs, device, seconds: { cruise: cruiseS, crash: crashS, rockets: rocketS }, did, notes: got.notes, ...(peersSeen.size ? { void: `the GPU was shared with ${[...peersSeen].join(', ')}` } : {}) }

  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'motion.json'), JSON.stringify({ ...got.dump, marks: got.marks, phases: got.phases, endMs }))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report))
  writeFileSync(join(out, 'result.json'), JSON.stringify({ meta, ...result }, null, 2))
  writeFileSync(join(out, 'summary.md'), markdown(result, meta))
  console.log(markdown(result, meta))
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
