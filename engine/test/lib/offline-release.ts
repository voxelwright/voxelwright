// Opt-in full-size proof. Two local sf/build.mjs outputs, previous pin then current.
// node engine/test/lib/offline-release.ts <previous> <current>
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { CHROME, here } from '../kit.mjs'
import { planPlace, type Manifest, type OfflinePlace, type OfflineStatus, type WireSizes } from '../../page/offline.ts'
import { formatBytes } from '../../page/offline-ui.ts'
import type { AddressInfo } from 'node:net'
import type { PipelineRegistrySnapshot } from '../../page/pipeline-registry.ts'

/** A build's `sf/current.json`, as far as this reads it. */
interface Pointer { release: string; manifest: string; offline?: Manifest['offline'] }

type Pipelines = Pick<PipelineRegistrySnapshot, 'loaderDismissed'> | undefined

// What the page code below puts on `window`, and reads from there by its bare name.
declare const window: Window & typeof globalThis & { place: OfflinePlace; run: Promise<unknown>; dir: () => Promise<FileSystemDirectoryHandle>; staged?: boolean; interrupt: boolean; during: OfflineStatus }
declare const place: typeof window.place
declare const dir: typeof window.dir

const json = path => JSON.parse(readFileSync(path) as Buffer & string)
const pin = json(join(here, 'sf/pilot/current.json')).release
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sum = items => items.reduce((n, o) => n + o.wire, 0)
const pathOf = o => new URL(o.url).pathname + (o.wire < o.bytes ? '.br' : '')
function build(dir) {
  const root = resolve(dir)
  const pointer: Pointer = json(join(root, 'sf/current.json'))
  const manifest = join(root, 'sf', pointer.manifest)
  const wire = join(dirname(manifest), 'wire.json')
  assert.equal(hash(readFileSync(manifest)), pointer.release)
  assert.ok(pointer.offline?.objects.length)
  const sizes: WireSizes = json(wire)
  assert.equal(sizes.version, 1)
  // Include build-only graphs too, even though neither tier needs to install them.
  const hashes = new Set()
  const data: Manifest = JSON.parse(readFileSync(manifest) as Buffer & string, (_, item) => {
    if (item?.sha256 && item.path) {
      const at = join(dirname(manifest), item.path)
      assert.equal(sizes.sizes[item.sha256], statSync(existsSync(at + '.br') ? at + '.br' : at).size, item.path)
      hashes.add(item.sha256)
    }
    return item
  })
  assert.equal(hashes.size, Object.keys(sizes.sizes).length)
  data.offline = pointer.offline
  const file = path => join(root, /^(\/assets|\/kit|\/bay|\/characters|\/weapons|\/page)\//.test(path) ? '' : 'sf', path)
  for (const tier of ['phone', 'desktop'] as const) {
    const plan = planPlace(data, pointer.release, new URL(pointer.manifest, 'http://localhost/'), tier, sizes)
    assert.ok(plan.exact)
    for (const o of plan.objects) {
      const at = file(new URL(o.url).pathname)
      const sent = existsSync(at + '.br') ? at + '.br' : at
      assert.equal(statSync(sent).size, o.wire, at)
    }
    console.log(tier, pointer.release, plan.objects.length, plan.wireBytes, 'wire.json', hash(readFileSync(wire)))
    if (tier === 'desktop') return { file, plan, pointer }
  }
}

const previous = build(process.argv[2])!, current = build(process.argv[3])!
assert.notEqual(previous.pointer.release, pin)
assert.equal(current.pointer.release, pin, 'build the current SF pin first')
const entry = readdirSync(current.file('/assets/')).find(n => /^offline-\w+\.js$/.test(n))
const types = { '.js': 'text/javascript', '.html': 'text/html', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css' }
let active = current, corrupt: string | null | undefined, tally: { path: string; wire: number }[] = [], disconnected = false
const server = createServer((req, res) => {
  if (disconnected) return res.destroy()
  const path = new URL(req.url!, 'http://localhost').pathname
  const send = (type, data) => {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store' })
    res.end(data)
  }
  if (path === '/settings') return send('text/html', Buffer.from('<!doctype html><main id="realm-sky"></main>'))
  if (path === '/ui.js') return send('text/javascript', Buffer.from(stripTypeScriptTypes(readFileSync(join(here, 'page/offline-ui.ts'), 'utf8'))))
  if (path === '/sw.js') return send('text/javascript', Buffer.from(stripTypeScriptTypes(readFileSync(join(here, '../services/deploy/sw.ts'), 'utf8'))))
  const release = path.startsWith('/assets/') ? current : active
  const file = release.file(path === '/' ? '/index.html' : path)
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end()
  const body = readFileSync(path === corrupt ? active.file('/' + active.pointer.manifest + '.br') : file)
  tally.push({ path, wire: body.length })
  send(types[extname(file)] ?? 'application/octet-stream', body)
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
const ctx = await chromium.launchPersistentContext('', { ...CHROME, viewport: { width: 1280, height: 800 } })
try {
  const page = await ctx.newPage()
  page.on('pageerror', e => console.error(e.message))
  const open = async () => {
    tally = []
    await page.goto(origin + '/settings')
    await page.evaluate(async entry => {
      const { OfflinePlace } = await import('/assets/' + entry) as typeof import('../../page/offline.ts')
      const { offlineMarkup, bindOffline } = await import('/ui.js' as string) as typeof import('../../page/offline-ui.ts')
      const source = { id: 'sf', name: 'San Francisco', pointer: new URL('/current.json', location.href) }
      const place = window.place = new OfflinePlace(source, { tier: 'desktop', storage: navigator.storage })
      const root = document.querySelector('main')!
      root.innerHTML = offlineMarkup(place.name, place.iosTab)
      const download = place.download.bind(place)
      place.download = () => window.run = download()
      window.dir = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('vw-tiles-v1', { create: true })
      bindOffline(root, place)
      place.onChange(s => {
        if (s.progress?.checking) window.staged = true
        if (s.state === 'downloading' && s.progress?.done! > 0 && window.interrupt) {
          window.interrupt = false
          window.during = s
          root.querySelector<HTMLElement>('.offline-pause')!.click()
        }
      })
    }, entry)
    await page.waitForFunction(() => place.snapshot.state !== 'unknown')
    console.log('metadata and shell', tally.length, sum(tally))
  }
  const check = async (state, verify = false) => {
    const { s, said, used, meter, resume, files } = await page.evaluate(async verify => {
      const q = name => document.querySelector<HTMLElement>('.offline-' + name)!
      const files: [string, number][] = []
      if (verify) for await (const [name, h] of (await dir()).entries()) {
        if (name.endsWith('.wire')) files.push([name.slice(0, 64), (await (h as FileSystemFileHandle).getFile()).size])
      }
      return { s: place.snapshot, said: q('said').textContent, used: q('used').textContent,
        meter: q('meter').hidden ? null : Number(q('meter').getAttribute('aria-valuenow')), resume: !q('resume').hidden, files }
    }, verify)
    console.log(state, said, used, meter, s.usage)
    assert.equal(s.state, state, s.message)
    const total = s.usage.offline + s.usage.cache + s.usage.cooked
    assert.ok(used.startsWith('Stored on this device: ' + formatBytes(total)))
    if (state === 'error' || state === 'paused') {
      assert.ok(resume)
      assert.equal(meter, Math.floor(100 * s.progress!.wireBytes / s.progress!.totalWire))
    }
    if (verify) {
      assert.equal(files.reduce((n, [, size]) => n + size, 0), s.usage.offline + s.usage.cache)
      if (state === 'kept') {
        assert.match(said, /no connection/)
        assert.deepEqual(new Map(files), new Map(active.plan.objects.map(o => [o.hash, o.wire! + 1])))
      }
    }
    return new Map(files)
  }
  const run = async (key, interrupt = false) => {
    tally = []
    await page.evaluate(interrupt => { window.interrupt = interrupt }, interrupt)
    await page.locator('.offline-' + key).click()
    await page.waitForFunction(() => ['error', 'paused', 'kept'].includes(place.snapshot.state), null, { timeout: 600_000 })
    await page.evaluate(() => window.run)
    const shell = tally.filter(o => o.path.startsWith('/assets/'))
    tally = tally.filter(o => !o.path.startsWith('/assets/'))
    console.log(key, tally.length, sum(tally), 'payload bytes,', sum(shell), 'decoder bytes')
  }
  const exact = expected => {
    assert.equal(tally.length, expected.length)
    assert.equal(sum(tally), sum(expected))
    assert.deepEqual(tally.map(o => o.path).sort(), expected.map(pathOf).sort())
  }

  await open()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 64 * 1024 ** 2 })
  await run('get')
  const admitted = await check('error', true)
  assert.match((await page.textContent('.offline-said'))!, /room/)
  // Chrome can mask the real quota in estimate(). It then rejects a write mid-batch.
  assert.ok(admitted.size < current.plan.objects.length)
  assert.equal(await page.evaluate(() => place.snapshot.progress!.done), admitted.size)
  await cdp.send('Storage.overrideQuotaForOrigin', { origin })
  await page.locator('.offline-clear').click()
  await page.waitForFunction(() => place.snapshot.state === 'none' && !place.snapshot.usage.offline)
  await run('get')
  await check('kept', true)
  exact(current.plan.objects)
  await page.locator('.offline-clear').click()
  await page.waitForFunction(() => place.snapshot.state === 'none' && !place.snapshot.usage.offline)
  assert.equal((await check('none', true)).size, 0)

  active = previous
  await open()
  await run('get', true)
  const partial = await check('paused', true)
  assert.ok(partial.size && partial.size < previous.plan.objects.length)
  const during = await page.evaluate(() => window.during)
  assert.equal(during.usage.offline, during.progress!.wireBytes + during.progress!.done)
  await open()
  await run('resume')
  const held = await check('kept', true)
  exact(previous.plan.objects.filter(o => !partial.has(o.hash)))

  active = current
  await open()
  await check('update')
  const delta = current.plan.objects.filter(o => !held.has(o.hash))
  assert.equal(await page.evaluate(() => place.snapshot.plan!.wireBytes), sum(delta))
  await run('get')
  exact(delta)
  await check('kept', true)

  // Leave the index intact. A valid Brotli stream of the wrong content must fail three times.
  const tile = current.plan.objects.find(o => o.url.endsWith('.bay'))
  corrupt = pathOf(tile)
  await page.evaluate(async hash => (await dir()).removeEntry(hash + '.wire'), tile!.hash)
  await open()
  await check('paused')
  await run('resume')
  await check('error', true)
  assert.deepEqual(tally.map(o => o.path), Array(3).fill(corrupt))
  corrupt = null
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js')
    const reg = await navigator.serviceWorker.ready
    if (!(reg as ServiceWorkerRegistration & { backgroundFetch?: object }).backgroundFetch) throw new Error('Native Background Fetch required')
  })
  await run('resume')
  assert.ok(await page.evaluate(() => window.staged), 'native transfer reached OPFS import')
  exact([tile])
  await check('kept', true)
  assert.ok(await page.evaluate(async () => !(await caches.keys()).some(k => k.startsWith('vw-place-'))))

  // Warm the actual shell once. Leave only its service worker cache, disconnect the
  // browser and the origin, and open the bundled game in a new tab with an empty heap.
  const launch = async () => {
    const game = await ctx.newPage()
    game.on('requestfailed', req => console.log('unavailable', new URL(req.url()).pathname))
    game.on('console', msg => { if (msg.type() === 'error') console.log(msg.text().slice(0, 180)) })
    game.on('pageerror', e => console.error(e.message))
    await game.goto(origin, { waitUntil: 'domcontentloaded' })
    const report = setInterval(async () => {
      console.log(await game.evaluate(() => [globalThis.engine?.seen, (globalThis.engine?.pipelines as Pipelines)?.loaderDismissed, document.body.innerText.slice(0, 160)]).catch(() => null))
    }, 15000)
    await game.waitForFunction(() => document.documentElement.dataset.failed === '1' ||
      (globalThis.engine?.seen?.whole > 0 && (engine.pipelines as Pipelines)?.loaderDismissed !== false), null, { timeout: 180_000 }).finally(() => clearInterval(report))
    assert.notEqual(await game.evaluate(() => document.documentElement.dataset.failed), '1', await game.evaluate(() => document.body.innerText.slice(0, 300)))
    assert.equal(await game.evaluate(() => JSON.parse(document.querySelector('script#realm')!.textContent!).pinned.release), pin)
    assert.ok(await game.evaluate(() => !!globalThis.__vwInstalledCityFiles))
    console.log('game launched', disconnected ? 'offline' : 'online')
    await game.waitForFunction(() => document.querySelector('#esc-pane-system .offline-said')?.textContent.includes('no connection'))
    const used = await game.textContent('#esc-pane-system .offline-used')
    console.log('Settings', used)
    assert.ok(used!.includes(formatBytes(current.plan.wireBytes + current.plan.objects.length) + ' kept for offline play'))
    await game.close()
  }
  await launch()
  await page.evaluate(async () => {
    for (const name of await caches.keys()) if (!name.startsWith('vw-shell-')) await caches.delete(name)
  })
  await cdp.send('Network.clearBrowserCache')
  await ctx.setOffline(true)
  disconnected = true
  await launch()
} finally {
  await ctx.close()
  server.close()
}
