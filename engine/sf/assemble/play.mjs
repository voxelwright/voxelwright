// Drive a candidate out of the actual starter garage in a reusable local
// SF build. No library edits, deploy or publication. The installed starter
// remains in the release and must never satisfy a missing candidate request.
// node engine/sf/assemble/play.mjs --dist <fast build> --out <assembly out>
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { plain } from '../../player/serve.mjs'
import { FACES, isStarter } from '../../page/driver.ts'
import { huskCandidate } from '../../page/husk-car.ts'
import { assertValidWheelId } from '../../page/wheel-pack.ts'
import { assertStablePaint, assertStarterPaint } from '../../test/lib/car-inspection.mjs'
import { drive } from '../../test/lib/drive.mjs'
import { inspectHuskPackFile } from '../husk-read.mjs'
import { checkEntry } from '../factory-car.mjs'
import { digest, packs } from '../packed-review.mjs'
import { reviewBrowser } from './review-browser.mjs'

const { values: args } = parseArgs({ options: {
  dist: { type: 'string' }, out: { type: 'string' }, as: { type: 'string', default: 'hoshi_wrt' },
  husk: { type: 'string', default: 'candidate' }, phone: { type: 'boolean' }, cold: { type: 'boolean' },
  quality: { type: 'string' }, 'check-hoshi': { type: 'boolean' },
} })
if (!args.dist || !args.out || !isStarter(args.as)) throw new Error('Supply --dist <fast SF build> --out <assembly out> [--as <starter>] [--phone] [--cold]')
const dist = resolve(args.dist), out = resolve(args.out), slot = args.as
const tier = args.phone ? 'phone' : 'desktop'
const target = new URL('http://127.0.0.1/sf/index.html?newGame=1&sound=0&weather=clear&scale=0.88')
for (const [key, val] of Object.entries({ husk: args.husk, huskAs: slot, huskVariant: tier, huskCar: slot })) target.searchParams.set(key, val)
const quality = args.quality ?? (args.cold ? 'ultra' : null)
if (quality) {
  if (!['min', 'med', 'high', 'ultra'].includes(quality)) throw new Error('Use --quality min|med|high|ultra')
  target.searchParams.set('quality', quality)
}
const core = readFileSync(join(out, 'car-core.json'))
const wheel = JSON.parse(core).motor?.wheels?.wheelId
if (wheel) target.searchParams.set('huskWheel', wheel)
const candidate = huskCandidate(target.href)
if (!candidate || !existsSync(join(dist, 'sf/index.html'))) throw new Error('Need a valid candidate name and an existing SF build')
const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')))
if (!existsSync(join(dist, 'sf', pointer.manifest))) throw new Error('Missing city manifest. Rebuild the local SF page against an installed release.')
const pack = readFileSync(join(out, 'game', packs[tier]))
const { header } = inspectHuskPackFile(packs[tier], pack, { release: true })
checkEntry(header)
assert.equal(header.variant, tier)
assert.equal(header.wheelId ?? null, wheel ?? null)
const files = new Map([[candidate.core,core], [candidate.pack(tier),pack]])
const wheelPack = wheel && readFileSync(join(out, 'wheel.bin'))
if (wheel) {
  assertValidWheelId(wheel)
  files.set('/workbench/asset/wheels/' + wheel + '.bin', wheelPack)
}
const shots = join(out, 'game', 'play', tier + (args.cold ? '-cold' : ''))
mkdirSync(shots, { recursive: true })
for (const file of ['play.json', 'failed.png', 'garage.png', 'repeat.png', 'street.png']) rmSync(join(shots, file), { force: true })
const requests = new Set(), errors = []
const serve = port => plain(dist, '127.0.0.1', port, { extra(req,res) {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  if (!path.startsWith('/workbench/asset/')) return false
  const bytes = files.get(path)
  if (!bytes || req.method !== 'GET' || 'http://' + req.headers.host !== site.url) {
    res.writeHead(404).end()
    return true
  }
  requests.add(path)
  res.writeHead(200, { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'application/octet-stream',
    'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' }).end(bytes)
  return true
} })
// A stable origin lets Chromium reuse the compiled shaders for the same
// build. A competing run gets a separate port and a private browser.
const site = await serve(args.cold ? 0 : 5779).catch(e => {
  if (e.code !== 'EADDRINUSE') throw e
  return serve(0)
})
const start = Date.now(), ms = () => Date.now()-start, times = {}
let browser, page
try {
  browser = await reviewBrowser({ cold: args.cold, width: args.phone ? 390 : 1280, height: args.phone ? 844 : 720 })
  page = browser.context.pages()[0] ?? await browser.context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => {
    if (/frame error|device lost|unhandled|validation error|huskCar\(/i.test(m.text())) errors.push(m.text().slice(0,240))
  })
  const wait = (fn, timeout = 20000) => page.waitForFunction(fn, null, { timeout })
  const shot = name => page.screenshot({ path: join(shots, name + '.png') })
  await page.addInitScript(avatar => {
    const bay = { stage: 'starter', identity: { name: 'Nova Tide', avatar } }
    localStorage.setItem('voxelwright.save', JSON.stringify({ v:1, records:{ intro:{ at:Date.now(), value:{ state:'unseen', bay } } } }))
  }, FACES[2])
  await page.goto(site.url + target.pathname + target.search, { waitUntil: 'domcontentloaded' })
  await wait(() => !!document.querySelector('#vw-fail-detail')?.textContent || globalThis.engine?.bootGate?.failed ||
    (globalThis.engine?.intro && !document.querySelector('#loading')), args.cold ? 400000 : 120000)
  const gate = await page.evaluate(() => globalThis.engine?.bootGate)
  assert.ok(gate?.ready && gate.dismissed && !gate.failed, 'startup checks must pass')
  times.ready = ms()
  console.log('Ready', times.ready, 'ms')
  await wait(() => document.querySelector('#mack')?.dataset.view === 'starter')
  times.starter = ms()
  await page.locator('#mack [data-model="' + slot + '"]').click({timeout:8000})
  await wait(() => document.querySelector('#mack button[type=submit]')?.disabled === false)
  times.painted = ms()
  const checkCar = async seated => {
    const result = await page.evaluate(({ seated, slot }) => {
      const e = engine, car = seated ? e.alive.riding : e.alive.things.find(t => t.alive && t.modelId === slot)
      const loaded = e.huskLoad?.models?.[slot]
      const model = e.huskStreet?.()?.models?.[slot]
      return { id:car?.modelId, husk:car?.husk?.id, wheel:car?.motor.wheels?.wheelId, wheels:car?.wheelProfile?.feet?.length,
        hidden:car && !!e.alive.pieces(car).body?.meshDrawn, ready:model?.levelsReady?.[model.variant === 'phone' ? 1 : 0],
        url:loaded?.url, bytes:loaded?.bytes, tier:loaded?.variant, failure:loaded?.error, preset:e.graphics.preset }
    }, { seated, slot })
    console.log(seated ? 'Street' : 'Starter',result)
    assert.equal(result.id, slot)
    assert.equal(result.husk, slot)
    assert.equal(result.wheel ?? null, wheel ?? null)
    assert.equal(result.wheels, 4)
    assert.ok(result.ready && result.hidden && !result.failure, 'the near mesh must replace the coarse body')
    assert.equal(result.tier, tier)
    if (quality) assert.equal(result.preset, quality, 'the requested graphics preset must be active')
    assert.equal(result.bytes,pack.length)
    assert.equal(new URL(result.url, site.url).pathname, candidate.pack(tier))
    for (const path of files.keys()) assert.ok(requests.has(path), 'candidate asset was never loaded: ' + path)
  }
  await checkCar(false)
  // The offer can become selectable before the Bay camera finishes its
  // exponential ease. A moving roof edge is not a same-pose flicker test.
  await page.evaluate(() => new Promise((resolve, reject) => {
    let previous, same = 0
    const start = performance.now()
    function measure() {
      const { x, y, z, yaw, pitch } = engine.pose
      const next = [x, y, z, yaw, pitch]
      if (!next.every(Number.isFinite)) return reject(new Error('Missing camera pose'))
      same = previous && next.every((v,i) => Math.abs(v - previous[i]) < 1e-5) ? same + 1 : 0
      previous = next
      if (same >= 3) return resolve()
      if (performance.now() - start > 20000) return reject(new Error('Starter camera did not settle'))
      requestAnimationFrame(measure)
    }
    requestAnimationFrame(measure)
  }))
  times.settled = ms()
  const first = await shot('garage')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const second = await shot('repeat')
  times.garage = ms()
  await page.locator('#mack button[type=submit]').click()
  for (const words of ['Solid choice', 'lose the heat']) {
    const quote = page.locator('#mack .mk-quote').filter({ hasText: words })
    await quote.waitFor({ timeout: 20000 })
    if (await quote.isVisible()) await quote.getByRole('button').click()
  }
  await wait(() => engine.intro.scene === 'exit')
  times.exiting = ms()
  await drive(page, [[51292,69775],[51287,69775.3],[51283,69777],[51280,69783],[51281,69798],[51284,69832]], e => e.intro.scene === 'street', 30000)
  assert.equal(await page.evaluate(() => engine.intro.scene), 'street')
  await checkCar(true)
  await shot('street')
  times.street = ms()
  assert.deepEqual(errors, [])
  if (args['check-hoshi']) {
    assertStarterPaint(first)
    if (!args.phone) assertStablePaint(first, second)
  }
  const preset = await page.evaluate(() => engine.graphics.preset)
  const report = { tier, slot, cold: !!args.cold, preset, pack: digest(pack), core: digest(core),
    wheel: wheelPack && digest(wheelPack), times }
  writeFileSync(join(shots,'play.json'), JSON.stringify(report,null,2)+'\n')
  console.log('OK',times, shots)
} catch(e) {
  if (page) {
    console.error('State',await page.evaluate(() => ({ scene:globalThis.engine?.intro?.scene, label:document.querySelector('#mack')?.innerText?.slice(0,180),
      load:globalThis.engine?.huskLoad?.error, failure:document.querySelector('#vw-fail-detail')?.textContent?.slice(0,180) })).catch(()=>null), errors.slice(-3))
    await page.screenshot({ path:join(shots,'failed.png'), timeout:5000 }).catch(()=>{})
  }
  throw e
} finally {
  try {
    if (!args.cold && page && !page.isClosed()) {
      // A playthrough may cache hundreds of MB in OPFS. Discard city
      // tiles and synthetic saves without purging the shader cache.
      await page.goto('about:blank')
      const session = await browser.context.newCDPSession(page)
      await session.send('Storage.clearDataForOrigin', { origin: site.url, storageTypes: 'all' })
      await session.detach()
    }
  } finally {
    try { await browser?.close() } finally { site.stop() }
  }
}
