// The SF realm where it is deployed (#450, deploy/): opened from a URL in Chrome with WebGPU, measured the way
// test/sf.mjs measures the local folder, but from Chrome's own count of the bytes on the wire (CDP encodedDataLength,
// headers included), since this host is not ours to ask.
//
//   node test/sf-live.mjs [--url https://voxels.world/] [--mbit 25] [--shots ~/.village/engine/deploy]
//
// It checks the default arrival, transfer budget, credits and public release cutline. A local folder can be
// measured the same way: --url http://127.0.0.1:<port>/sf/index.html
// beside `node player/serve.mjs --dir dist-sf --port <port>`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { chromium } from 'playwright'
import { unpack } from '../page/pack.ts'
import { arg, CHROME } from './kit.mjs'

const url = arg('url', 'https://voxels.world/'), mbit = Number(arg('mbit', '25')), shots = arg('shots', join(homedir(), '.village', 'engine', 'deploy'))
const mb = (n) => Math.round((n / 1048576) * 100) / 100
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
mkdirSync(shots, { recursive: true })

const browser = await chromium.launch(CHROME)
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const cdp = await context.newCDPSession(page)
await cdp.send('Network.enable')
await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: (mbit * 1e6) / 8, uploadThroughput: (5 * 1e6) / 8 })
/** Every response that finished: its address, its status, the bytes on the wire and when (ms since 1970). */
const asked = new Map(), done = []
cdp.on('Network.responseReceived', (e) => asked.set(e.requestId, { url: e.response.url, status: e.response.status, encoding: e.response.headers['content-encoding'] ?? e.response.headers['Content-Encoding'] ?? '' }))
cdp.on('Network.loadingFinished', (e) => { const a = asked.get(e.requestId); if (a) done.push({ ...a, wire: e.encodedDataLength, at: Date.now() }) })
/** When each request that runs the Worker (deploy/cloudflare.config.ts runWorkerFirst; the rest are free static
 * assets) was made. Counted on the context: the page's own session does not see what its workers ask for. */
const ranWorker = [], copies = [], hosts = new Set([new URL(url).host])
// The default address redirects (voxelwright.world to voxels.world): count on the host the page lands on as well.
page.on('framenavigated', (f) => { if (f === page.mainFrame() && /^https?:/.test(f.url())) hosts.add(new URL(f.url()).host) })
// runWorkerFirst's rules, `!` ones first: a stored `.br` copy under releases/ or bay/ is a free static asset
// (engine/page/stored.ts reads those, #1113). Counted when the answer comes, so one the service worker gave from its
// cache (it never left the device) is not.
const storedCopy = (path) => /^\/(?:releases|bay)\/.*\.br$/.test(path)
const releasePath = /^(?:\/sf)?\/releases\/([^/]+)\/(.+)$/
/** Downloaded VXPK packs (count per `<pin>/packs/<name>.pack`), their indexed members, and any individually requested release members (#1112). */
const packsSeen = new Map(), packedMembers = new Set(), individualMembers = new Set()
const packIndexJobs = [], packIndexIndexed = new Set(), packIndexErrors = []
const indexPackBytes = (pin, path, buf) => {
  const isVxpk = buf.length >= 4 && buf[0] === 0x56 && buf[1] === 0x58 && buf[2] === 0x50 && buf[3] === 0x4b
  const raw = isVxpk ? buf : path.endsWith('.br') ? brotliDecompressSync(buf) : buf
  for (const member of unpack(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)).keys()) {
    packedMembers.add(`${pin}/${member}`)
  }
}
context.on('response', (res) => {
  const to = new URL(res.url())
  if (res.fromServiceWorker() || !hosts.has(to.host)) return
  // The Worker sends `Vary: Accept-Encoding` with what it answers under releases/ (deploy/worker.mjs); a static asset
  // does not. A copy that carries it ran the Worker: runWorkerFirst's `!` rules did not hold on this host.
  if (storedCopy(to.pathname) && !/accept-encoding/i.test(res.headers().vary ?? '')) copies.push(Date.now())
  else if (/^\/(?:releases|bay|api)\/|^\/weather$/.test(to.pathname)) ranWorker.push({ at: Date.now(), path: to.pathname })
  if (!res.ok()) return
  const relMatch = releasePath.exec(to.pathname)
  if (!relMatch) return
  const pin = relMatch[1], rel = relMatch[2].replace(/\.br$/, ''), key = `${pin}/${rel}`
  if (rel.startsWith('packs/') && rel.endsWith('.pack')) {
    packsSeen.set(key, (packsSeen.get(key) ?? 0) + 1)
    if (!packIndexIndexed.has(key)) {
      packIndexIndexed.add(key)
      packIndexJobs.push(
        res.body()
          .catch(async () => {
            const r = await fetch(res.url())
            if (!r.ok) throw new Error(`HTTP ${r.status}`)
            return Buffer.from(await r.arrayBuffer())
          })
          .then((buf) => indexPackBytes(pin, to.pathname, buf))
          .catch((err) => { packIndexErrors.push(`${rel}: ${err?.message ?? err}`) }),
      )
    }
  } else {
    individualMembers.add(key)
  }
})
const sent = (to) => {
  const kinds = {}
  let n = 0, wire = 0
  for (const d of done) {
    if (d.at > to) continue
    n++; wire += d.wire
    const path = new URL(d.url).pathname, kind = path.includes('/tiles/') ? 'tiles' : path.includes('/far/') ? 'far' : path.includes('/releases/') ? 'release' : /\.(js|wasm|css|woff2)$/.test(path) ? 'code' : 'other'
    kinds[kind] = (kinds[kind] ?? 0) + d.wire
  }
  const workerPaths = ranWorker.filter((r) => r.at <= to).map((r) => r.path)
  return { requests: n, workerRequests: workerPaths.length, workerPaths, storedCopies: copies.filter((at) => at <= to).length, wireMB: mb(wire), of: Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, mb(v)])) }
}

const results = { url, at: new Date().toISOString() }
try {
  console.log(`${url}: first visit (cold cache, ${mbit} Mbit/s, 40 ms)`)
  await page.goto(url)
  await page.waitForFunction(() => globalThis.engine?.seen?.first > 0, null, { timeout: 180_000 })
  await page.waitForFunction(() => globalThis.engine.seen.near > 0, null, { timeout: 240_000 })
  await page.waitForFunction(() => globalThis.engine.seen.whole > 0, null, { timeout: 300_000 })
  const t = await page.evaluate(() => ({ origin: performance.timeOrigin, ...globalThis.engine.seen }))
  results.load = { firstFrameMs: Math.round(t.first), placeShownMs: Math.round(t.near), wholeMs: Math.round(t.whole), untilFirstFrame: sent(t.origin + t.first), untilPlaceShown: sent(t.origin + t.near), untilWhole: sent(t.origin + t.whole) }
  const brotli = done.filter((d) => new URL(d.url).pathname.includes('/releases/')), squeezed = brotli.filter((d) => d.encoding === 'br' || new URL(d.url).pathname.endsWith('.br')).length
  console.log(`  place shown at ${results.load.placeShownMs} ms: ${JSON.stringify(results.load.untilPlaceShown)}`)
  console.log(`  first frame: ${JSON.stringify(results.load.untilFirstFrame)}; whole: ${JSON.stringify(results.load.untilWhole)}`)
  // What one visit costs of the Workers Free plan's day (guide/deploy.md "What traffic costs", #1090, #1113).
  const wPaths = results.load.untilWhole.workerPaths
  console.log(`  ${results.load.untilWhole.workerRequests} Worker requests until whole${wPaths.length ? ` (${wPaths.slice(0, 5).join(', ')}${wPaths.length > 5 ? ', …' : ''})` : ''} (Free plan: 100,000 a day for all visitors)`)
  // The counter sees the city's files (its workers' asks too): a count of none would be a broken counter, not a free visit.
  check(results.load.untilWhole.workerRequests + results.load.untilWhole.storedCopies > 0, `${results.load.untilWhole.storedCopies} stored copies and ${results.load.untilWhole.workerRequests} Worker requests counted until whole`)
  // #1113: the city's files come as free static copies; the Worker answers the rest (the weather, files without a copy).
  check(results.load.untilWhole.workerRequests < 20, `${results.load.untilWhole.workerRequests} Worker requests until whole (bound 20, #1113)${wPaths.length ? `: ${wPaths.slice(0, 5).join(', ')}` : ''}`)
  // Measured on 2026-12-01 (#427): 8.63 MB live (code 2.08 MB: core.wasm 0.82 + main/chunks 1.26; other 2.14 MB:
  // kerbs.bin 0.54 + places.json 0.43 + bridges.bin 0.03 + loader/assets; release 1.44 MB; tiles 2.97 MB).
  check(results.load.untilPlaceShown.wireMB < 10, `${results.load.untilPlaceShown.wireMB} MB over the wire until the place is shown (bound 10 MB)`)
  check(brotli.length > 0 && squeezed === brotli.length, `${squeezed} of ${brotli.length} release files came as Brotli (a stored .br copy, or sent with Content-Encoding: br)`)
  await page.screenshot({ path: join(shots, 'opening.png') })
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })

  const inside = await page.waitForFunction(() => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet,
    null, { timeout: 60_000 }).then(() => true, () => false)
  check(inside, 'the default arrival puts the player on foot in the city')
  await page.waitForTimeout(1500)
  await Promise.all(packIndexJobs)
  const duplicatePackMembers = [...individualMembers].filter((k) => packedMembers.has(k)).map((k) => k.split('/').slice(1).join('/'))
  const refetchedPacks = [...packsSeen.entries()].filter(([, n]) => n > 1).map(([k, n]) => `${k.split('/').slice(1).join('/')} (x${n})`)
  const refetchedSingletonPacks = [...packsSeen.entries()]
    .filter(([k, n]) => n > 1 && /\/packs\/(?:cars|landing|life-meta)\.pack$/.test(k))
    .map(([k, n]) => `${k.split('/').slice(1).join('/')} (x${n})`)
  results.packs = { downloaded: packsSeen.size, members: packedMembers.size, duplicateMembers: duplicatePackMembers, refetchedPacks, refetchedSingletonPacks, indexErrors: packIndexErrors }
  check(packIndexErrors.length === 0 && packsSeen.size > 0, `read VXPK indexes for ${packsSeen.size} downloaded packs (${packedMembers.size} members)${packIndexErrors.length ? `: ${packIndexErrors.slice(0, 3).join('; ')}` : ''}`)
  check(duplicatePackMembers.length === 0, `${duplicatePackMembers.length} of ${packedMembers.size} downloaded pack members also requested individually${duplicatePackMembers.length ? `: ${duplicatePackMembers.slice(0, 5).join(', ')}${duplicatePackMembers.length > 5 ? ', …' : ''}` : ''}`)
  check(refetchedSingletonPacks.length === 0, `singleton packs fetched at most once${refetchedSingletonPacks.length ? `: ${refetchedSingletonPacks.join(', ')}` : ''}`)
  await page.screenshot({ path: join(shots, 'explore.png') })

  // The credits, opened from Settings.
  await page.click('#realm .fold')
  await page.waitForTimeout(300)
  await page.click('#realm .sky .sky-credits-link')
  await page.waitForTimeout(300)
  const text = await page.evaluate(() => document.querySelector('#first-credits').innerText)
  for (const name of ['OpenStreetMap', 'Mapillary', 'DataSF']) check(text.includes(name), `the Credits key opens a list naming ${name}`)
  await page.screenshot({ path: join(shots, 'credits.png') })
  await page.keyboard.press('Escape')
  // Escape closed the credits only. The gear is hidden while Settings is open, so close it with its own key.
  await page.click('#realm-sky .esc-close')
  check(await page.locator('#realm-sky').isHidden(), 'Settings closes again')

  const publicRelease = await page.locator('html').getAttribute('data-public-release') !== null
  const host = new URL(page.url()).hostname
  const publicHost = ['voxels.world', 'www.voxels.world', 'voxelwright.world', 'www.voxelwright.world'].includes(host)
  if (publicHost) check(publicRelease, 'the deployed realm uses the public shell')
  if (publicRelease) {
    const cut = await page.evaluate(() => ({
      servers: !!document.querySelector('#realm .lobbies, #realm .esc-servers'),
      tuner: !!globalThis.engine.raceTuner,
      boards: globalThis.engine.boards?.records.length ?? 0,
      alpha: !!document.querySelector('#alpha-notice, script[src="/alpha.js"]'),
    }))
    check(!cut.servers && !cut.tuner && !cut.boards && !cut.alpha, 'public gameplay hides servers, tuning, test boards and the alpha notice')
  }
  if (publicRelease || host === 'dev.voxels.world') {
    for (const path of ['logo.png', 'icons/favicon.png', 'og.png', 'robots.txt', 'CREDITS.txt']) {
      const response = await fetch(new URL(path, page.url()))
      check(response.ok && (!path.endsWith('.png') || response.headers.get('content-type')?.startsWith('image/png')), `${path} serves its realm asset`)
    }
  }
  if (publicHost) {
    for (const route of ['blog/', 'blog/tags/', 'blog/voxelmorphism/', 'blog/feed.xml', 'blog/sitemap.xml', 'blog/llms.txt', 'blog/index.md', 'blog/site.js']) {
      const response = await fetch(new URL(route, page.url()))
      check(response.ok, `${route} reaches the blog`)
    }
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} catch (e) {
  failures.push(String(e?.message ?? e))
  console.error(e)
} finally {
  writeFileSync(join(shots, 'results.json'), JSON.stringify(results, null, 2))
  await browser.close()
}
console.log(failures.length ? `${failures.length} failed` : 'all ok', `(pictures and results in ${shots})`)
process.exit(failures.length ? 1 : 0)
