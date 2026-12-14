// Two different release URLs on one real Chrome origin. Count actual tile requests, including
// Brotli copies. Each reload loses every in-memory table, the cook worker and its Wasm instance.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { pilotDirectory } from '../serve/studio.mjs'
import { here, start } from './kit.mjs'

const dir = pilotDirectory(here, 'tiles')
const source = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const records = Object.entries(source.levels[0].tiles).slice(0, 21)
const bodies = new Map(records.map(([,r]) => [r.path, brotliCompressSync(readFileSync(join(dir, r.path)), { params: { [constants.BROTLI_PARAM_QUALITY]: 2 } })]))
const { url, page, check, failures, finish } = await start()
try {
  const p = await page()
  let downloads = 0, cooks = 0, current, json, entries
  p.on('worker', w => { if (w.url().includes('bay-cook')) cooks++ })
  await p.route('**/cache-test', r => r.fulfill({ contentType: 'text/html', body:
    '<script type="application/json" id="realm">' + JSON.stringify({ release: '/current.json', world: { bay: '1' } }) + '</script>' }))
  await p.route('**/current.json', r => r.fulfill({ json: current }))
  await p.route('**/releases/**', r => {
    const path = new URL(r.request().url()).pathname.split('/').slice(3).join('/')
    if (path === 'manifest.json.br') return r.fulfill({ body: brotliCompressSync(json) })
    if (path === 'manifest.json') return r.fulfill({ body: json })
    downloads++
    const body = bodies.get(path.replace(/\.br$/, ''))
    if (!body) return r.fulfill({ status: 404 })
    return r.fulfill({ body: path.endsWith('.br') ? body : readFileSync(join(dir, path)) })
  })
  for (const visit of [0, 1, 2, 3]) {
    // A valid empty custom section changes the cooker identity without touching a tile.
    if (visit === 3) await p.route('**/page/core.wasm', route => route.fulfill({
      contentType: 'application/wasm',
      body: Buffer.concat([readFileSync(join(here, 'page/core.wasm')), Buffer.from([0, 3, 2, 82, 51])]),
    }))
    downloads = cooks = 0
    entries = records.slice(visit ? 1 : 0, visit ? 21 : 20)
    json = JSON.stringify({ version: 1, frame: source.frame, names: {}, credits: [], levels: [
      { ...source.levels[0], tiles: Object.fromEntries(entries), sea: [] },
    ] })
    const release = createHash('sha256').update(json).digest('hex')
    current = { version: 1, release, manifest: '/releases/' + release + '/manifest.json' }
    await p.goto(url + '/cache-test')
    const tally = await p.evaluate(async ({ keys, expected }) => {
      const b = await import('/page/bay.ts')
      await b.compileCore(location.origin + '/page/core.wasm')
      for (const k of keys) {
        const bytes = await b.tile(0, k)
        if (new DataView(bytes).getUint32(0, true) !== 0x43594142) throw new Error('uncooked ' + k)
      }
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('vw-tiles-v1', { create: true })
      for (let i = 0; i < 100; i++) {
        let complete = 0
        for await (const [name, handle] of root.entries()) {
          if (name.includes('.bayc') && (await handle.getFile().catch(() => null))?.size > 76) complete++
        }
        if (complete >= expected) return b.tally
        await new Promise(r => setTimeout(r, 50))
      }
      throw new Error('cooked writes did not settle')
    }, { keys: entries.map(([k]) => k), expected: [20, 21, 21, 41][visit] })
    console.log({ visit, downloads, cooks, cookedHits: tally.cookedHits })
    check(downloads === [20,1,0,0][visit], 'only changed hashes downloaded on visit ' + visit)
    check(tally.cookedHits === [0,19,20,0][visit], 'cooked tile hits on visit ' + visit)
    if (visit === 3) check(cooks > 0, 'changed Wasm recooks from cached wire bytes')
    if (visit === 2) check(!cooks, 'warm session never started bay-cook')
  }
} catch (err) { failures.push(String(err)) }
await finish('stream-r3-cache')
