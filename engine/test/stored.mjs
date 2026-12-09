// A release or bay file read from its stored Brotli copy, a free static asset, instead of the plain address that runs
// the Worker (#1113, page/stored.ts). Runs the real module against a stand-in `fetch` (Node decodes Brotli in a stream,
// as Safari 18.4+ and Firefox 147+ do) and the deploy's routing rules through the same matcher Cloudflare uses. Shows:
//   (a) a file with a `.br` copy is asked for once, as `.br`, and comes back decoded, typed and without the copy's length;
//   (b) a file with no copy falls back to the plain address, and a host with no copies at all stops being asked for them;
//   (c) files outside releases/ and bay/, and an aborted ask, never make a second request;
//   (d) the deploy routes the `.br` copies to static assets and everything else under releases/ and bay/ to the Worker.
//
//   node test/stored.mjs
import { readFileSync } from 'node:fs'
import { brotliCompressSync } from 'node:zlib'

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
const asked = []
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
  const { r, bytes, asked } = await take('/releases/abc/manifest.json')
  check(asked.join() === '/releases/abc/manifest.json.br', `asked once, for the copy (${asked.join()})`)
  check(same(bytes, plain), 'decoded to the plain bytes')
  check(r.headers.get('content-type') === 'application/json' && !r.headers.has('content-length'), 'typed by its own extension, without the compressed length')
  check(/immutable/.test(r.headers.get('cache-control') ?? ''), "keeps the copy's caching (bay.ts skips a digest it checked this session)")
}

console.log('a copy cut short')
{
  const { bytes, asked } = await take('/releases/abc/cut.bin')
  check(asked.join() === '/releases/abc/cut.bin.br,/releases/abc/cut.bin', `falls back to the plain address (${asked.join()})`)
  check(same(bytes, plain), 'with the plain bytes, not a failed read')
}

console.log('a file with no copy, and a host with none')
{
  const { bytes, asked } = await take('/releases/abc/names/tiny.json')
  check(asked.join() === '/releases/abc/names/tiny.json.br,/releases/abc/names/tiny.json', `falls back to the plain address (${asked.join()})`)
  check(same(bytes, plain), 'with the plain bytes')
  await take('/releases/abc/manifest.json')
  for (let i = 0; i < 3; i++) await take('/bay/marks.bin')
  const { bytes: after, asked: last } = await take('/bay/marks.bin')
  check(last.join() === '/bay/marks.bin', `after three misses in a row, asks only the plain address (${last.join()})`)
  check(same(after, plain), 'and still gets the file')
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

console.log('the deploy sends copies as static assets')
{
  // deploy/cloudflare.config.ts's world rules, through Cloudflare's matcher (workers-shared rules-engine.ts:
  // `*` is `.*`, anchored; a `!` rule wins over the rest).
  const src = readFileSync(new URL('../../deploy/cloudflare.config.ts', import.meta.url), 'utf8')
  const rules = JSON.parse(/runWorkerFirst: (\[[^\]]*\]),\n\s*\},\n\s*entrypoint: "\.\/world-worker\.mjs"/.exec(src)?.[1] ?? '[]')
  const glob = (rule) => new RegExp(`^${rule.split('*').map((s) => s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('.*')}$`)
  const runsWorker = (path) => !rules.filter((r) => r.startsWith('!')).some((r) => glob(r.slice(1)).test(path)) && rules.filter((r) => !r.startsWith('!')).some((r) => glob(r).test(path))
  check(rules.length > 0, `found the world rules (${rules.join(' ')})`)
  for (const path of ['/releases/abc/tiles/0/1_2.bin.br', '/releases/abc/manifest.json.br', '/bay/marks.bin.br']) check(!runsWorker(path), `${path} is a static asset`)
  for (const path of ['/releases/abc/tiles/0/1_2.bin', '/releases/abc/manifest.json', '/bay/marks.bin', '/weather', '/api/feedback']) check(runsWorker(path), `${path} runs the Worker`)
}

if (failures.length) { console.log(`\nstored: ${failures.length} failed`); process.exit(1) }
console.log('\nstored: all passed')
