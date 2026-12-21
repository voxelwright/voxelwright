// A release or bay file read from its stored Brotli copy, a free static asset, instead of the plain address that runs
// the Worker (#1113, page/stored.ts). Runs the real module against a stand-in `fetch` (Node decodes Brotli in a stream,
// as Safari 18.4+ and Firefox 147+ do) and the deploy's routing rules through the same matcher Cloudflare uses. Shows:
//   (a) a file with a `.br` copy is asked for once, as `.br`, and comes back decoded, typed and without the copy's length;
//   (b) a file with no copy falls back to the plain address, and a host with no copies at all stops being asked for them;
//   (c) files outside releases/ and bay/, and an aborted ask, never make a second request;
//   (d) the deploy routes the `.br` copies to static assets and everything else under releases/ and bay/ to the Worker;
//   (e) where there is no stream decoder (Chromium), the wasm decoder (page/brotli.wasm, core/brotli) gives the same
//       bytes, a copy it cannot decode falls back, and a decoder that will not load sends every ask to the plain address.
//
//   npm run core && node test/stored.mjs
import { existsSync, readFileSync } from 'node:fs'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const plain = new TextEncoder().encode(JSON.stringify({ tiles: Array.from({ length: 400 }, (_, i) => [i, i * 2]) }))
const files = new Map([
  ['/releases/abc/manifest.json.br', brotliCompressSync(plain)],
  ['/releases/abc/manifest.json', plain],
  ['/releases/abc/names/tiny.json', plain],
  ['/bay/marks.bin', plain],
  ['/kit/x.json', plain],
  ['/releases/abc/cut.bin.br', brotliCompressSync(plain).subarray(0, 40)],
  ['/releases/abc/cut.bin', plain],
])
const asked = [], posted = []
// The service worker's side: what the module tells it to keep or drop.
Object.defineProperty(globalThis.navigator, 'serviceWorker', { value: { controller: { postMessage: (m) => posted.push(m) } }, configurable: true })
globalThis.fetch = async (url, init) => {
  const path = new URL(String(url)).pathname
  asked.push(path)
  if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
  const body = files.get(path)
  return body
    ? new Response(body, { status: 200, headers: { 'Content-Length': String(body.byteLength), 'Cache-Control': 'public, max-age=31536000, immutable' } })
    : new Response('not here', { status: 404 })
}
const { fetchStored, decodesBrotli } = await import('../page/stored.ts')
const at = (p) => `https://voxels.world${p}`
const take = async (p, init) => { asked.length = 0; const r = await fetchStored(at(p), init); return { r, bytes: r.ok ? new Uint8Array(await r.arrayBuffer()) : null, asked: [...asked] } }
const same = (a, b) => a && a.length === b.length && a.every((v, i) => v === b[i])

console.log('a file with a stored copy')
check(decodesBrotli, 'this Node decodes Brotli in a stream')
{
  const { r, bytes, asked: wire } = await take('/releases/abc/manifest.json')
  check(wire.join() === '/releases/abc/manifest.json.br', `asked once, for the copy (${wire.join()})`)
  check(same(bytes, plain), 'decoded to the plain bytes')
  check(r.headers.get('content-type') === 'application/json' && !r.headers.has('content-length'), 'typed by its own extension, without the compressed length')
  check(/immutable/.test(r.headers.get('cache-control') ?? ''), "keeps the copy's caching (bay.ts skips a digest it checked this session)")
  check(r.headers.get('x-vw-wire') === at('/releases/abc/manifest.json.br'), 'names the copy that came over the wire (the service worker keeps that one)')
}

console.log('a copy cut short')
{
  posted.length = 0
  const cut = await take('/releases/abc/cut.bin')
  check(cut.asked.join() === '/releases/abc/cut.bin.br,/releases/abc/cut.bin', `falls back to the plain address (${cut.asked.join()})`)
  check(same(cut.bytes, plain), 'with the plain bytes, not a failed read')
  check(posted.length === 1 && posted[0].type === 'EVICT_RELEASE_ASSET' && posted[0].url === at('/releases/abc/cut.bin.br'), 'and the bad copy leaves the service worker\'s cache')
}

console.log('a file with no copy, and a host with none')
{
  const tiny = await take('/releases/abc/names/tiny.json')
  check(tiny.asked.join() === '/releases/abc/names/tiny.json.br,/releases/abc/names/tiny.json', `falls back to the plain address (${tiny.asked.join()})`)
  check(same(tiny.bytes, plain), 'with the plain bytes')
  // Copies have come on this host: files without one (Brotli did not shrink them) never make it stop asking.
  for (let i = 0; i < 4; i++) await take('/bay/marks.bin')
  const kept = await take('/releases/abc/manifest.json')
  check(kept.asked.join() === '/releases/abc/manifest.json.br', `a host that has copies is never given up on (${kept.asked.join()})`)
  // A host with none (the page server), in a fresh module: missing files whose plain address is missing too say
  // nothing; three misses whose plain address answers do.
  const none = await import('../page/stored.ts?nocopies')
  const ask = async (p) => { asked.length = 0; await none.fetchStored(at(p)); return [...asked] }
  for (let i = 0; i < 4; i++) await ask('/releases/abc/gone.bin')
  check((await ask('/bay/marks.bin')).join() === '/bay/marks.bin.br,/bay/marks.bin', 'missing files, plain and copy, do not count')
  await ask('/bay/marks.bin'); await ask('/bay/marks.bin')
  const last = await ask('/bay/marks.bin')
  check(last.join() === '/bay/marks.bin', `after three copies missing in a row beside plain files, asks only the plain address (${last.join()})`)
}

console.log('nothing asked twice')
{
  const outside = await take('/kit/x.json')
  check(outside.asked.join() === '/kit/x.json', 'a file outside releases/ and bay/ is asked as it is')
  const stop = new AbortController(); stop.abort()
  // The module gave up above (a host with no copies); a fresh one answers for an aborted ask.
  const fresh = await import(`../page/stored.ts?abort`)
  asked.length = 0
  const thrown = await fresh.fetchStored(at('/releases/abc/manifest.json'), { signal: stop.signal }).then(() => null, (e) => e)
  check(thrown?.name === "AbortError" && asked.length === 1, `an aborted ask throws and is not asked again (${asked.join()})`)
}

console.log('the wasm decoder, as Chromium uses it')
{
  const wasmAt = new URL('../page/brotli.wasm', import.meta.url)
  check(existsSync(wasmAt), 'page/brotli.wasm is built (npm run core)')
  // Bigger than the decoder's first memory, across three files in a row, so its memory grows under the caller.
  const big = new TextEncoder().encode(JSON.stringify(Array.from({ length: 120_000 }, (_, i) => ({ i, x: (i * 7919) % 1000, s: `s${(i * 31) % 997}` }))))
  for (const [i, f] of [plain, big, plain].entries()) {
    files.set(`/releases/abc/w${i}.bin.br`, brotliCompressSync(f))
    files.set(`/releases/abc/w${i}.bin`, f)
  }
  const brotli = await import('../page/brotli.ts')
  // A decoder that will not load (its fetch here answers 404): the file comes plain, and so does every one after.
  const broken = await import('../page/stored.ts?noload')
  broken.useWasmDecoder()
  asked.length = 0
  const first = new Uint8Array(await (await broken.fetchStored(at('/releases/abc/w0.bin'))).arrayBuffer())
  check(same(first, plain), `a decoder that will not load: the plain file (${asked.map((p) => p.split('/').pop()).join()})`)
  asked.length = 0
  await broken.fetchStored(at('/releases/abc/w1.bin'))
  check(asked.join() === '/releases/abc/w1.bin', `and only the plain address after that (${asked.join()})`)

  await brotli.brotliDecoder(readFileSync(wasmAt))
  const wasm = await import('../page/stored.ts?wasm')
  wasm.useWasmDecoder()
  for (const [i, f] of [plain, big, plain].entries()) {
    asked.length = 0
    const got = new Uint8Array(await (await wasm.fetchStored(at(`/releases/abc/w${i}.bin`))).arrayBuffer())
    check(same(got, f) && asked.length === 1, `w${i}.bin (${(f.byteLength / 1e6).toFixed(2)} MB) decoded from its copy alone`)
  }
  asked.length = 0
  const cut = new Uint8Array(await (await wasm.fetchStored(at('/releases/abc/cut.bin'))).arrayBuffer())
  check(same(cut, plain) && asked.length === 2, `a copy cut short: the plain file (${asked.join()})`)
  asked.length = 0
  await wasm.fetchStored(at('/releases/abc/w0.bin'))
  check(asked.join() === '/releases/abc/w0.bin.br', 'and the decoder is kept for the next file')
  // Past the decoder's cap (256 MiB): refused as a bad copy, not a trap that would end the decoder.
  const huge = new Uint8Array(300 << 20)
  files.set('/releases/abc/huge.bin.br', brotliCompressSync(huge, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 1 } }))
  files.set('/releases/abc/huge.bin', plain)
  asked.length = 0
  const capped = new Uint8Array(await (await wasm.fetchStored(at('/releases/abc/huge.bin'))).arrayBuffer())
  check(same(capped, plain) && asked.length === 2, `a copy that decodes past 256 MiB falls back (${asked.join()})`)
  asked.length = 0
  await wasm.fetchStored(at('/releases/abc/w0.bin'))
  check(asked.join() === '/releases/abc/w0.bin.br', 'and the decoder is still used after it')
  // A decoder that will not load leaves the copies alone: nothing evicted.
  check(!posted.some((m) => m.type === 'EVICT_RELEASE_ASSET' && /w[01]\.bin\.br$/.test(m.url)), 'a decoder that will not load evicts nothing')
}

console.log('the landing reads the same copies, as a worker does (#2288)')
{
  // zahynailo.dev's landing (`VW_LANDING`) holds the release's files as their `.br` copies (sf/landing.mjs). Its workers
  // are the realm's builds and never see `VW_LANDING`: the page must ask exactly what they ask.
  globalThis.VW_LANDING = true
  const landing = await import('../page/stored.ts?landing')
  delete globalThis.VW_LANDING
  asked.length = 0
  await landing.fetchStored(at('/releases/abc/manifest.json'))
  check(asked.join() === '/releases/abc/manifest.json.br', `on the landing, the .br copy first, as in a worker (${asked.join()})`)
}

console.log('the deploy sends copies as static assets')
{
  // deploy/cloudflare.config.ts's world rules, through Cloudflare's matcher (workers-shared rules-engine.ts:
  // `*` is `.*`, anchored; a `!` rule wins over the rest).
  const src = readFileSync(new URL('../../services/deploy/cloudflare.config.ts', import.meta.url), 'utf8')
  const rules = JSON.parse(/runWorkerFirst: (\[[^\]]*\]),\n\s*\},\n\s*entrypoint: "\.\/world-worker\.mjs"/.exec(src)?.[1] ?? '[]')
  const glob = (rule) => new RegExp(`^${rule.split('*').map((s) => s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('.*')}$`)
  const runsWorker = (path) => !rules.filter((r) => r.startsWith('!')).some((r) => glob(r.slice(1)).test(path)) && rules.filter((r) => !r.startsWith('!')).some((r) => glob(r).test(path))
  check(rules.length > 0, `found the world rules (${rules.join(' ')})`)
  for (const path of ['/releases/abc/tiles/0/1_2.bin.br', '/releases/abc/manifest.json.br', '/bay/marks.bin.br']) check(!runsWorker(path), `${path} is a static asset`)
  for (const path of ['/releases/abc/tiles/0/1_2.bin', '/releases/abc/manifest.json', '/bay/marks.bin', '/weather', '/api/feedback']) check(runsWorker(path), `${path} runs the Worker`)
  // sf/build.mjs preloads the `.br` copy of manifest.json so the <head> preload hits static assets and matches fetchStored (#1113).
  const buildSrc = readFileSync(new URL('../sf/build.mjs', import.meta.url), 'utf8')
  check(buildSrc.includes('href="${pointer.manifest}.br"') && !buildSrc.includes('href="${pointer.manifest}"'), 'sf/build.mjs preloads the static .br copy of manifest.json, not the plain Worker URL')
}

if (failures.length) { console.log(`\nstored: ${failures.length} failed`); process.exit(1) }
console.log('\nstored: all passed')
