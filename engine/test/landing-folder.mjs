// The landing's folder (sf/landing.mjs, #708) holds what the landing's page and its workers ask for (#2288):
//   (a) `reached` takes every asset the code names: its chunks, workers and core, and its stylesheets (#1500 made them
//       files of their own and the landing's folder went without them: the settings panel came unstyled);
//   (b) the city's files are written as page/stored.ts reads them, run here against a host of that folder with no
//       `fetch` of the landing's own, as in the far unpack worker (#974 moved the far tiles there and every one of
//       them 404'd against the folder's `.gz` copies): each comes back whole, asked once, never a 404;
//   (c) a binary file goes only as its copy, a file Brotli does not shrink goes as it is, files outside releases/ and
//       bay/ are never copied, and a copy is kept in the build's cache by content.
//
//   node test/landing-folder.mjs
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { putLandingFile, reached } from '../sf/landing.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const root = mkdtempSync(join(tmpdir(), 'landing-folder-'))
try {
  console.log('the code the landing reaches')
  {
    const assets = join(root, 'assets')
    mkdirSync(assets, { recursive: true })
    const put = (name, text) => writeFileSync(join(assets, name), text)
    put('landing-0badf00d.js', 'import("./l-chunk-11111111.js");const s=new URL("./realm-ui-22222222.css",import.meta.url);"./not-an-asset.css"')
    put('l-chunk-11111111.js', 'new Worker(new URL("./far-unpack-33333333.js",import.meta.url));new Worker(new URL(`./worker-88888888.js${q}${f}`,import.meta.url));new URL(`./core-44444444.wasm`,import.meta.url);"(./play-hud-55555555.css)"')
    put('far-unpack-33333333.js', 'new URL("./brotli-66666666.wasm",import.meta.url)')
    put('core-44444444.wasm', 'wasm')
    put('worker-88888888.js', 'self.onmessage=()=>{}')
    put('brotli-66666666.wasm', 'wasm')
    put('realm-ui-22222222.css', '.esc{}')
    put('play-hud-55555555.css', '.hud{}')
    put('c-unrelated-77777777.js', 'game')
    const got = reached(assets, 'landing-0badf00d.js')
    check(got.includes('realm-ui-22222222.css') && got.includes('play-hud-55555555.css'), `its stylesheets (${got.filter((f) => f.endsWith('.css')).join(', ') || 'none'})`)
    check(['l-chunk-11111111.js', 'far-unpack-33333333.js', 'worker-88888888.js', 'core-44444444.wasm', 'brotli-66666666.wasm'].every((f) => got.includes(f)), 'its chunks, its workers (one named with a query built at run time), the core and the brotli decoder')
    check(!got.includes('c-unrelated-77777777.js') && !got.includes('not-an-asset.css'), 'nothing it does not name, and no name that is not a file')
  }

  console.log('the city, as page/stored.ts reads it in a worker')
  const dest = join(root, 'landing'), cache = join(root, 'br')
  const tile = Buffer.from('BAY1 ' + 'a voxel tile, rows of the same cells '.repeat(900))
  const files = {
    'releases/p/packs/landing.pack': Buffer.from('VXPK ' + 'far faces of the skyline '.repeat(2000)),
    'releases/p/tiles/0/1_2.bay': tile,
    'releases/p/manifest.json': Buffer.from(JSON.stringify({ tiles: Array.from({ length: 300 }, (_, i) => [i, i * 3]) })),
    'releases/p/names/tiny.json': Buffer.from('{}'),
    'bay/marks.bin': Buffer.from('MRK1 ' + 'paint '.repeat(4000)),
    'bay/noise.bin': randomBytes(4096),
    'eggs/lockers.json': Buffer.from(JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ egg: 'rickroll', at: i })))),
  }
  for (const [path, body] of Object.entries(files)) putLandingFile(dest, path, body, { brCache: cache, quality: 5 })
  const has = (p) => existsSync(join(dest, p))
  check(has('releases/p/packs/landing.pack.br') && !has('releases/p/packs/landing.pack'), 'the far pack only as its .br copy')
  check(has('releases/p/tiles/0/1_2.bay.br') && !has('releases/p/tiles/0/1_2.bay') && has('bay/marks.bin.br') && !has('bay/marks.bin'), 'tiles and the bay\'s files only as their copies')
  check(has('releases/p/manifest.json.br') && has('releases/p/manifest.json'), 'JSON with its copy and as it is')
  check(!has('releases/p/names/tiny.json.br') && has('releases/p/names/tiny.json') && !has('bay/noise.bin.br') && has('bay/noise.bin'), 'a file Brotli does not shrink, as it is')
  check(has('eggs/lockers.json') && !has('eggs/lockers.json.br'), 'nothing outside releases/ and bay/ copied')
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [e.name]))
  check(!walk(dest).some((f) => f.endsWith('.gz')), 'no .gz anywhere')
  check(readdirSync(cache).length >= 4, `copies kept in the build's cache by content (${readdirSync(cache).length})`)

  // The host: the folder, as zahynailo.dev's static assets answer it (a `.br` as plain bytes, a miss as 404).
  const asked = []
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname.slice(1)
    asked.push(path)
    return has(path) ? new Response(readFileSync(join(dest, path)), { status: 200 }) : new Response('<!doctype html>404', { status: 404, headers: { 'Content-Type': 'text/html' } })
  }
  // As in a worker: the realm's own build of stored.ts, never told it is the landing.
  const { fetchStored } = await import('../page/stored.ts?worker')
  for (const [path, body] of Object.entries(files)) {
    if (!/^(releases|bay)\//.test(path)) continue
    asked.length = 0
    const r = await fetchStored(`https://zahynailo.dev/${path}`)
    const got = r.ok ? Buffer.from(await r.arrayBuffer()) : null
    check(!!got && got.equals(body), `${path} comes back whole (${asked.join(' then ')})`)
    // A file with a copy is asked once; one without (Brotli did not shrink it) falls back to the plain address, as on
    // voxels.world (page/stored.ts).
    const copied = has(`${path}.br`)
    check(copied ? asked.length === 1 : asked.join() === `${path}.br,${path}`, copied ? `${path} asked once, no 404` : `${path} has no copy: asked as it is after one miss`)
  }
  // And on the page, which is told.
  globalThis.VW_LANDING = true
  const page = await import('../page/stored.ts?page')
  delete globalThis.VW_LANDING
  asked.length = 0
  const r = await page.fetchStored('https://zahynailo.dev/releases/p/packs/landing.pack')
  check(r.ok && Buffer.from(await r.arrayBuffer()).equals(files['releases/p/packs/landing.pack']) && asked.join() === 'releases/p/packs/landing.pack.br', `the page asks what the worker asks (${asked.join()})`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failures.length) { console.log(`\nlanding-folder: ${failures.length} failed`); process.exit(1) }
console.log('\nlanding-folder: all passed')
