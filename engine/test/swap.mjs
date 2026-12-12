// The core swapped while the game runs (#264, the workshop): a world with a rule, an actor, edits and a page open;
// the core's file changes (a build); the server is told to look; the world's process and the page each take the
// new module and go on. Nothing is started again and the page is not loaded again. Says what is kept and what is lost.
//
//   node test/swap.mjs [--edits 400]
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { arg, chrome, here, still } from './kit.mjs'
import { until, wait, world } from './plugkit.mjs'

const w = await world(), { check } = w
const wasm = join(here, 'page', 'core.wasm'), bytes = readFileSync(wasm), edits = Number(arg('edits', '400'))
/** A build: the same module with custom sections added, so it is another file to everyone who reads it. */
const build = (n) => writeFileSync(wasm, Buffer.concat([bytes, ...Array.from({ length: n }, () => Buffer.from([0, 2, 1, 120]))]))
const browser = await chrome()
try {
  await w.post('join', { by: 'wren', at: [700, 4060] })
  await w.rule('teller', `on('start', (world) => world.actor('teller', { name: 'Odile', at: [700, 4009] }))\non('tick', (world) => { world.keep.n = (world.keep.n || 0) + 1 })`)
  await until('the rule runs', async () => (await w.how('teller'))?.actors === 1)
  // Things done to the world: holes in the road (kept), and many small edits to have something to send again.
  await w.post('ask', { by: 'wren', blast: [720, 154, 4070], radius: 4, spark: false })
  for (let i = 0; i < edits; i++) { await w.post('ask', { by: 'wren', edit: [0, 760 + (i % 100) * 3, 156 + Math.floor(i / 100) * 3, 4070, 1, 8], release: [760, 156, 4070] }); if (i % 50 === 49) await wait(900) }
  await wait(2500)
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })).newPage()
  page.on('pageerror', (e) => w.failures.push(`page error: ${e.message}`))
  const initial = createHash('sha256').update(bytes).digest('hex')
  const requests = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === '/page/core.wasm') requests.push(url.searchParams.get('v'))
  })
  build(8) // Unpublished bytes must not reach the joining page.
  await page.goto(`${w.url}/city?shared=1&fly=0&x=72&z=409`)
  await page.waitForFunction(() => globalThis.engine?.plugins, null, { timeout: 90_000 })
  await still(page)
  build(0)
  check(requests[0] === initial && w.said.some(m => m.core === initial && m.receipt),
    'the shared page boots with the running build even if the next build is on disk')
  await page.evaluate(() => {
    const world = globalThis.engine.world, recore = world.recore
    globalThis.installs = 0
    world.recore = function (...args) { globalThis.installs++; return recore.apply(this, args) }
  })
  /** A row of cells through the hole and the heap, as the world's process has them. */
  const cells = async () => { const out = []; for (let x = 712; x <= 728; x += 2) for (const y of [152, 154, 156]) out.push((await w.send(`/world/at?x=${x}&y=${y}&z=4070`)).kind); return out.join(' ') }
  const loaded = await page.evaluate(() => performance.timeOrigin), before = await cells(), hole = await w.send('/world/at?x=720&y=154&z=4070'), calls = (await w.how('teller')).calls
  // Something in the air as the swap happens: a ball thrown high.
  await w.post('ask', { by: 'wren', ball: { from: [700, 400, 4070], speed: [0, 300, 0], radius: 3, kind: 12 } })
  await until('the ball is in the air', async () => (await page.evaluate(() => globalThis.engine.bodies)) > 0)
  await page.evaluate(() => { globalThis.gaps = []; let last = performance.now(); const tick = (now) => { globalThis.gaps.push(now - last); last = now; requestAnimationFrame(tick) }; requestAnimationFrame(tick) })
  await wait(500)

  build(1)
  // A second build lands between the world's swap and the page's fetch.
  // Return what the real server serves, then restore build 1 for the status check.
  const wanted = createHash('sha256').update(readFileSync(wasm)).digest('hex')
  let received, attempts = 0
  await page.route('**/page/core.wasm?v=*', async route => {
    build(2)
    try {
      const response = await route.fetch()
      received = createHash('sha256').update(await response.body()).digest('hex')
      await route.fulfill({ response })
    } finally { build(1) }
  }, { times: 1 })
  // A network disconnect and then a transient server error lose the first
  // two confirmations. Neither should trigger another installation.
  await page.route('**/world/core', route => {
    if (++attempts === 1) return route.abort()
    if (attempts === 2) return route.fulfill({ status: 503 })
    return route.continue()
  }, { times: 3 })
  const t0 = performance.now(), r = await w.send('/core/look', { method: 'POST' }), took = performance.now() - t0, home = r.worlds[0]
  check(r.changed && !home.error, `the world's process took the new core while it ran: ${home.instantiate} ms to start the module, ${home.ms} ms with ${home.edits} edits sent again (${took.toFixed(0)} ms for the request)`)
  const after = await cells()
  check(hole.kind !== hole.ground && before === after && new Set(before.split(' ')).size > 1, `what was done to the world is in the new core: a row of cells through the blast reads the same before and after (${after})`)
  await until('the rule goes on', async () => (await w.how('teller')).calls > calls + 1)
  const how = await w.how('teller')
  check(how.actors === 1 && how.error === '' && (await w.get('around?by=wren')).you, 'the rule, its actor and someone in a seat went on as they were: they are the process\'s, not the core\'s')
  const pageMs = await page.waitForFunction(() => globalThis.engine.plugins.took['the core'], null, { timeout: 20_000 }).then((h) => h.jsonValue())
  check(received === wanted && wanted.startsWith(r.core), 'the announced build stays pinned across a file replacement')
  const remade0 = performance.now()
  await page.waitForFunction(() => globalThis.engine.world.stats.stale > 0, null, { timeout: 20_000 }).catch(() => {})
  await page.waitForFunction(() => globalThis.engine.world.stats.stale === 0 && globalThis.engine.world.stats.wanted === 0, null, { timeout: 120_000 })
  const remade = performance.now() - remade0, made = await page.evaluate(() => globalThis.engine.world.stats.ready)
  const gaps = (await page.evaluate(() => globalThis.gaps)).slice(2).sort((a, b) => a - b)
  check((await page.evaluate(() => performance.timeOrigin)) === loaded, `the page, not loaded again, took it too: ${pageMs.toFixed(0)} ms on its own thread, every sector (${made}) made again by the new core behind the picture in ${(remade / 1000).toFixed(1)} s; frames meanwhile ${gaps[gaps.length >> 1].toFixed(1)} ms at the middle, ${gaps[Math.floor(gaps.length * 0.99)].toFixed(0)} ms at the 99th in a hundred, ${gaps.at(-1).toFixed(0)} ms the worst`)
  const air = await page.evaluate(() => globalThis.engine.bodies)
  check(air === 0, `what was lost: the ball that was in the air is gone from the world and from the page (the page now counts ${air} bodies)`)
  const again = await until('the page retries lost confirmations', async () => {
    if (attempts !== 3) return
    const status = await w.send('/core/look', { method: 'POST' })
    const page = status.pages?.[0]
    if (page?.applied === 1 && page.workers?.sectors[r.core] === 1 && page.workers.shadow[r.core] === 1) return status
  })
  check(attempts === 3 && await page.evaluate(() => globalThis.installs) === 1,
    'a lost POST and a 503 take three confirmation attempts but only one installation')
  check(!again.changed, 'told to look again with nothing built, nothing is swapped')
  // The page took the new build. The other reader (plugkit) only watches
  // the stream, so the server has no evidence that it applied anything.
  const reports = again.pages?.[0]
  check(reports?.core === r.core && reports.applied === 1 && reports.unconfirmed === 1,
    'a page confirms the build separately from the world and a silent reader')
  check(reports.workers.sectors[r.core] === 1 && reports.workers.shadow[r.core] === 1 && reports.workers.sectors.unknown === 1,
    'the sector and foot workers independently acknowledged the new build')
  const receipt = w.said.find(m => m.core === r.core)?.receipt
  const report = state => w.post('core', { receipt, state })
  await report('retrying')
  check((await w.send('/core/look', { method: 'POST' })).pages?.[0]?.retrying === 1, 'a page waiting for tiles is reported separately')
  await report('applied')
  const workerReport = (sequence, sectors) => w.post('core', { receipt, state: 'applied', sequence, sectors, shadow: r.core })
  await workerReport(2, initial)
  await workerReport(1, r.core)
  const recovered = (await w.send('/core/look', { method: 'POST' })).pages[0]
  check(recovered.applied === 2 && recovered.workers.sectors[initial] === 1 && recovered.workers.shadow[r.core] === 2,
    'a worker rollback is visible independently of page dispatch and survives an out-of-order reply')
  check((await workerReport(3, 'invalid')).refused === 400, 'unknown worker build values are refused')
  check((await report('retrying')).refused === 409, 'a late progress report cannot undo a completed reload')

  // Edits asked for while a swap is under way: none may miss the new core. Thirty are sent with the look, not after
  // it. Then the core is swapped once more with nothing going on: that one is made from the world's file alone, so
  // if the two worlds read the same, every edit the file has was in the core, and none was done twice.
  const row = async () => { const out = []; for (let i = 0; i < 30; i++) out.push((await w.send(`/world/at?x=${800 + i * 4}&y=155&z=4072`)).kind); return out.join(' ') }
  const empty = await row()
  build(2)
  const asks = Array.from({ length: 30 }, (_, i) => w.post('ask', { by: 'wren', edit: [0, 800 + i * 4, 155, 4072, 1, 8 + 256 * (i % 7)], release: [800 + i * 4, 155, 4072] }))
  const during = await w.send('/core/look', { method: 'POST' })
  check((await fetch(w.url + '/page/core.wasm?v=' + r.core)).status === 410, 'a retired build URL never serves newer bytes')
  check((await report('applied')).refused === 409, 'a receipt from the previous build cannot confirm its replacement')
  const taken = (await Promise.all(asks)).filter((a) => a.asked).length
  await wait(2500)
  const live = await row()
  build(3)
  const quiet = await w.send('/core/look', { method: 'POST' })
  const rejected = await until('the third notification', () => w.said.find(m => m.core === quiet.core))
  await w.post('core', { receipt: rejected.receipt, state: 'failed' })
  check((await w.send('/core/look', { method: 'POST' })).pages?.[0]?.failed === 1, 'a rejected page build is visible even after the world succeeded')
  const fromFile = await row()
  check(during.changed && quiet.changed && taken === 30 && live !== empty && live === fromFile, `thirty edits asked for as a swap began (${during.worlds[0].held} of what was said to the world waited for its history): the world reads the same as one made again from its file alone, so none missed the new core and none was done twice`)
  const both = await Promise.all([(build(4), w.send('/core/look', { method: 'POST' })), w.send('/core/look', { method: 'POST' })])
  check(both.filter((r) => r.changed).length === 1 && both.every((r) => !r.worlds.some((x) => x.error)), 'two looks at once are one swap: the second waits and finds nothing changed')

  // Fire is carried across: what the old core said was alight is lit again in the new one.
  for (let i = 0; i < 6; i++) await w.post('ask', { by: 'wren', edit: [0, 700 + i * 5, 157, 4090, 3, 10], release: [700 + i * 5, 157, 4090] })
  await wait(2500)
  await w.post('ask', { by: 'wren', ignite: [712, 157, 4090], radius: 8 })
  await until('the wood burns', async () => (await page.evaluate(() => globalThis.engine.burning)) > 20, 15_000)
  const alight = await page.evaluate(() => globalThis.engine.burning)
  build(5)
  const fire = (await w.send('/core/look', { method: 'POST' })).worlds[0]
  await wait(700)
  const after2 = await page.evaluate(() => globalThis.engine.burning)
  check(fire.relit > 0 && after2 > 0, `fire is carried across: ${alight} cells were alight, the ${fire.relit} the old core named were lit again, and ${after2} burn in the new one`)

  // A person on foot: the core their body walks in takes the new build too, and they stand where they stood.
  await page.evaluate(() => { const p = globalThis.engine.pose; p.x = 70; p.z = 406; globalThis.engine.me.walk(true) })
  await until('on their feet', () => page.evaluate(() => globalThis.engine.me.feet !== null), 15_000)
  await wait(4000)
  const stood = await page.evaluate(() => globalThis.engine.me.feet.at)
  build(6)
  const last = await w.send('/core/look', { method: 'POST' })
  await wait(4000)
  const stands = await page.evaluate(() => globalThis.engine.me.on && globalThis.engine.me.feet?.at)
  await page.keyboard.down('KeyW'); await wait(1500); await page.keyboard.up('KeyW')
  const walked = await page.evaluate(() => globalThis.engine.me.feet?.at)
  check(stands && Math.hypot(stands[0] - stood[0], stands[2] - stood[2]) < 6 && Math.abs(stands[1] - stood[1]) < 3 && walked && Math.hypot(walked[0] - stands[0], walked[2] - stands[2]) > 5, `a person on foot stands where they stood after the swap (feet at ${stood.map(Math.round)} then ${stands && stands.map(Math.round)}) and walks on in the new core (${walked && Math.round(Math.hypot(walked[0] - stands[0], walked[2] - stands[2]))} cells)`)

  // Wake a realm while an unpublished candidate is on disk. Restore the old
  // file before looking, as on a rollback with no successful rollout.
  await w.send('/realms', { method: 'POST', body: JSON.stringify({ name: 'Hill' }) })
  build(7)
  requests.length = 0
  await page.goto(`${w.url}/city?realm=hill&fly=0`)
  await page.waitForFunction(() => globalThis.engine?.plugins, null, { timeout: 90_000 })
  await still(page)
  build(6)
  const rollback = await until('the newly awake realm confirms its startup build', async () => {
    const status = await w.send('/core/look', { method: 'POST' })
    if (status.pages.some(p => p.realm === 'hill' && p.applied === 1)) return status
  })
  const hill = rollback.pages.find(p => p.realm === 'hill')
  check(!rollback.changed && hill?.core === last.core && hill.applied === 1 && requests[0] === last.core,
    'a newly awake realm and its joining page use the accepted snapshot across rollback')

  // Retire the version in the HTML before the browser can fetch its Wasm.
  // The retry must take the new pin even with a third file on disk.
  requests.length = 0
  let newest
  await page.route(`**/page/core.wasm?v=${last.core}`, async route => {
    build(7)
    newest = (await w.send('/core/look', { method: 'POST' })).core
    build(8)
    await route.continue()
  }, { times: 1 })
  await page.reload()
  await page.waitForFunction(() => globalThis.engine?.plugins, null, { timeout: 90_000 })
  check(newest && requests[0] === last.core && requests[1] === newest && !requests.includes(null),
    'a retired boot URL refreshes the realm pin without fetching the mutable file')
} catch (e) { w.failures.push(String(e?.stack ?? e)) } finally { writeFileSync(wasm, bytes) }
await browser.close().catch(() => {})
w.finish('swap')
