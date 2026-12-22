// The landing's folder (#708, page/landing.ts): what zahynailo.dev's front page needs to draw the realm's first view,
// and nothing else, laid out as voxels.world lays out the realm (the page at the root, the engine's folders beside
// it), for deploy/assemble.mjs to put at zahynailo.dev's root under the site.
//
// - The page: the realm's own (sf/index.html as sf/build.mjs writes it) with the landing's bundle in place of the
//   realm's, `data-play` (where PLAY goes) on <html>, and the realm's record without what
//   only the game reads (kept things, street life, the packs of names, cars and life).
// - The code: the landing's bundle and every file it reaches (its chunks, the workers it starts, the core, the sound's
//   worklet), found by following each `./<name>.js|wasm` a file names.
// - The city: the release's pointer and manifest, the tiles the sectors the view sees (page/landing-view.ts) read and
//   those the page's core asks round the eye, the far model's landing cut, and the names of the squares the view
//   sees; the road's marks and kerbs only from the street graphs of those squares (the squares they cover go in the
//   record, as for the realm).
// - The release's and the bay's files (releases/, bay/) beside their stored Brotli copy `<file>.br` where Brotli makes
//   them smaller, as voxels.world has them (#1113, page/stored.ts): zahynailo.dev runs no Worker code, so a `.br` is a
//   plain static asset there too, and page/stored.ts asks for it and decodes it on the page and in every worker alike.
//   A .bay, .far, .bin or .pack with a copy goes only as the copy (#2288: the landing's own `.gz` copies, read through
//   a `fetch` patched on the page's thread alone, were never asked for once the far tiles came from a worker, #974).
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { brotliCompressSync, constants } from 'node:zlib'
import { kerbsBytes, kerbsIn } from './kerbs.mjs'
import { rulesFile } from './place-rules.mjs'
import { marksBytes, marksIn, squaresBytes } from './marks.mjs'
import { unseen } from '../page/landing-view.ts'

/** The world's boxes (world.ts, main.ts `levels` and `grid` on a desk): how many, the sectors a side of each, their cells. */
const LEVELS = 9, GRID = 16, SIDE = 64
/** What the page's own core asks round the eye whatever it sees, per level of tiles (bay.ts `near`, a desk's). */
export const CORE_NEAR = [2000, 4000, 8000]
/** How far round the arrival (cells) the road's marks, kerbs and names are kept, where the view sees: as box 4 of cells. */
export const GRAPH_REACH = 10400
/** The folders whose files page/stored.ts asks for as their stored Brotli copy first (its `STORED`). */
const STORED = /^(?:releases|bay)\//
/** The binary files kept only as their Brotli copy when they have one (deploy/assemble.mjs `BROTLI_ONLY_BINARY`). */
const BINARY = /\.(bay|far|bin|pack)$/
const PLAY = 'https://voxels.world/'

/** A 1 km square's key (`542.7_4173.5`, UTM km) to its box in cells, as bay.ts `squareBox`. */
const squareBox = (square) => {
  const [e, n] = square.split('_').map(Number)
  const x0 = Math.round((e * 1000 - 500000) * 10), z1 = Math.round((4250000 - n * 1000) * 10)
  return [x0, z1 - 10000, x0 + 10000, z1]
}
const within = (box, x, z, reach) => x + reach >= box[0] && x - reach <= box[2] && z + reach >= box[1] && z - reach <= box[3]

/**
 * Every asset a bundled file names as `./<file>` beside it (its chunks, the workers it starts, the core, the brotli
 * decoder, its stylesheets: #2288, the page's CSS left the bundle in #1500 and the landing went without it), and
 * theirs, from `start`. A name that is not in `assetDir` is not an asset (a word in a string); `.js` files are followed.
 */
export function reached(assetDir, start) {
  const seen = new Set([start]), todo = [start]
  while (todo.length) {
    const file = todo.pop(), text = readFileSync(join(assetDir, file), 'utf8')
    for (const [, name] of text.matchAll(/["'`(]\.\/([A-Za-z0-9_.-]+\.[A-Za-z0-9]+)(?![A-Za-z0-9_.-])/g)) {
      if (seen.has(name) || !existsSync(join(assetDir, name))) continue
      seen.add(name)
      if (name.endsWith('.js')) todo.push(name)
    }
  }
  return [...seen].sort()
}

/**
 * The landing's way of writing a file at `path` under `dest` (#2288): under releases/ and bay/ beside its stored
 * Brotli copy where Brotli makes it smaller, and a binary one only as that copy, as voxels.world's deploy has them
 * (page/stored.ts reads either). `brCache` is the build's folder of copies by content (sf/build.mjs `CACHE`), so a tile
 * the realm compresses too is compressed once; `quality` is the build's.
 */
export function putLandingFile(dest, path, body, { brCache = null, quality = 11 } = {}) {
  const to = join(dest, path)
  mkdirSync(dirname(to), { recursive: true })
  const copy = STORED.test(path) ? brotliCopy(body, brCache, quality) : null
  if (copy && copy.length < body.length) {
    writeFileSync(`${to}.br`, copy)
    if (BINARY.test(path)) return
  }
  writeFileSync(to, body)
}

function brotliCopy(body, brCache, quality) {
  const cached = brCache && join(brCache, `${createHash('sha256').update(body).update(`q${quality}`).digest('hex')}.br`)
  if (cached && existsSync(cached)) return readFileSync(cached)
  const copy = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
  if (cached) {
    mkdirSync(brCache, { recursive: true })
    const part = `${cached}.${process.pid}.part`
    writeFileSync(part, copy)
    renameSync(part, cached)
  }
  return copy
}

/**
 * Writes `<out>/landing/` from the realm's build in `out`. `page` is sf/index.html as written, `realm` the record in it,
 * `script` the landing bundle's file name under assets/, `pointer` and `manifest` the release's, `graphs` the city run's
 * street graphs. Says what it wrote.
 */
export function writeLanding({ out, page, realm, script, pointer, manifest, graphs, brCache = null, quality = 11 }) {
  const dest = join(out, 'landing')
  rmSync(dest, { recursive: true, force: true })
  const put = (path, body) => putLandingFile(dest, path, body, { brCache, quality })
  const copy = (from, path) => put(path, readFileSync(from))
  const [ax, , az] = realm.arrive.at
  // What the view sees (page/landing-view.ts), from the far model's wedge; without one, all round.
  const wedge = manifest.far?.wedge
  const sees = (box) => !wedge || !unseen(wedge, box[0], box[1], box[2], box[3])

  // ── The code ──
  const assetDir = join(out, 'assets'), code = reached(assetDir, script)
  for (const f of code) copyFileSync(join(assetDir, f), join(mkdirOf(join(dest, 'assets')), f))
  cpSync(join(out, 'kit'), join(dest, 'kit'), { recursive: true })
  if (existsSync(join(out, 'page/sound/ai'))) cpSync(join(out, 'page/sound/ai'), join(dest, 'page/sound/ai'), { recursive: true })

  // ── The road's marks and kerbs round the arrival ──
  const near = mkdtempSync(join(tmpdir(), 'landing-graphs-'))
  try {
    let kept = 0
    for (const f of readdirSync(graphs).filter((f) => f.endsWith('.json'))) {
      const box = squareBox(f.slice(0, -5))
      if (!within(box, ax, az, GRAPH_REACH) || !sees(box)) continue
      symlinkSync(join(graphs, f), join(near, f))
      kept++
    }
    if (!kept) throw new Error(`no street graph within ${GRAPH_REACH / 10} m of the arrival in ${graphs}`)
    const marks = marksIn(near)
    put('bay/marks.bin', marksBytes(marks))
    const squares = squaresBytes(marks)
    put('bay/marks-squares.bin', squares)
    put('bay/kerbs.bin', kerbsBytes(kerbsIn(near)))
    // (Its far model is the landing's cut alone, so no landmark's own far tile either.)
    realm = { ...realm, bay: { ...realm.bay, far: undefined, marksSquares: Buffer.from(squares).toString('base64') } }
  } finally {
    rmSync(near, { recursive: true, force: true })
  }
  for (const f of ['heroes.json', 'bridges.bin', 'landmarks.bin', 'tunnels.bin', rulesFile(pointer)]) copy(join(out, 'bay', f), `bay/${f}`)

  // ── The city: the pointer, the manifest, the tiles and names round the arrival, the far model's landing cut ──
  const rel = dirname(pointer.manifest), from = join(out, 'sf', rel)
  copy(join(out, 'sf/current.json'), 'current.json')
  copy(join(from, 'manifest.json'), `${rel}/manifest.json`)
  // The tiles: each one a sector the view sees reads (the world's columns, as worker.ts asks bay.ts `need`: the finest
  // tiles for cells up to 8, the next for 16, the coarsest past; a finest tile's neighbours within 96 cells too), every
  // box sector by sector a box and a sector round the eye's, and what the page's core asks round the eye.
  const keys = new Set()
  const keysOf = (x0, z0, x1, z1, t) => {
    const size = manifest.levels[t].size, reach = t ? 0 : 96
    for (let tz = Math.floor((z0 - reach) / size); tz <= Math.floor((z1 - 1 + reach) / size); tz++) for (let tx = Math.floor((x0 - reach) / size); tx <= Math.floor((x1 - 1 + reach) / size); tx++) keys.add(`${t}/${tx}_${tz}`)
  }
  for (let lod = 0; lod < LEVELS; lod++) {
    const wide = SIDE << lod, cell = 1 << lod, t = cell <= 8 ? 0 : cell <= 16 ? 1 : 2, cx = Math.floor(ax / wide), cz = Math.floor(az / wide), half = GRID / 2 + 1
    for (let sz = cz - half; sz <= cz + half; sz++) for (let sx = cx - half; sx <= cx + half; sx++) {
      const x0 = sx * wide, z0 = sz * wide
      if (sees([x0, z0, x0 + wide, z0 + wide])) keysOf(x0, z0, x0 + wide, z0 + wide, t)
    }
  }
  CORE_NEAR.forEach((r, t) => keysOf(ax - r, az - r, ax + r, az + r, t))
  let tiles = 0, tileBytes = 0
  for (const key of keys) {
    const [t, tile] = key.split('/'), rec = manifest.levels[Number(t)]?.tiles[tile]
    if (!rec) continue // the sea's, or past the city: no file
    copy(join(from, rec.path), `${rel}/${rec.path}`)
    tiles++; tileBytes += rec.bytes
  }
  let names = 0
  for (const [square, rec] of Object.entries(manifest.names ?? {})) {
    const box = squareBox(square)
    if (!within(box, ax, az, GRAPH_REACH) || !sees(box)) continue
    copy(join(from, rec.path), `${rel}/${rec.path}`)
    names++
  }
  if (realm.packs?.landing) copy(join(from, realm.packs.landing), `${rel}/${realm.packs.landing}`)
  else for (const rec of Object.values(manifest.far?.landing?.tiles ?? {})) copy(join(from, rec.path), `${rel}/${rec.path}`)

  // ── Beside the page: the loader's postcards, the credits, the eggs ──
  for (const f of readdirSync(join(out, 'sf'))) if (/^loader-card-.*\.webp$/.test(f) || f === 'CREDITS.txt') copy(join(out, 'sf', f), f)
  if (existsSync(join(out, 'sf/eggs'))) cpSync(join(out, 'sf/eggs'), join(dest, 'eggs'), { recursive: true })

  // ── The page ──
  // Not what only the game reads: its kept things, its street life, and the packs it alone opens (names come square
  // by square, the few round the eye).
  const { kept: _kept, street: _street, ...record } = realm
  const packs = realm.packs ? Object.fromEntries(Object.entries(realm.packs).filter(([k]) => k === 'dir' || k === 'landing')) : undefined
  const landing = { ...record, ...(packs ? { packs } : {}) }
  const html = page
    .replace('<html lang="en">', `<html lang="en" data-play="${PLAY}">`)
    .replace(/<!--vw-preloads-->[\s\S]*?<!--\/vw-preloads-->/, '')
    .replace(/<link rel="modulepreload" href="[^"]+">/, `<link rel="modulepreload" href="./assets/${script}">`)
    .replace(/<script type="application\/json" id="realm">[\s\S]*?<\/script>/, () => `<script type="application/json" id="realm">${JSON.stringify(landing).replace(/</g, '\\u003c')}</script>`)
    .replace(/<script type="module" src="[^"]+">/, `<script type="module" src="./assets/${script}">`)
  if (!html.includes(`src="./assets/${script}"`) || !html.includes('data-play')) throw new Error('sf/index.html changed shape: the landing page was not written (sf/landing.mjs)')
  writeFileSync(join(dest, 'index.html'), html)

  let files = 0, bytes = 0
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const at = join(d, e.name); if (e.isDirectory()) walk(at); else { files++; bytes += statSync(at).size } } }
  walk(dest)
  return { files, mb: (bytes / 1048576).toFixed(1), code: code.length, tiles, tileMb: (tileBytes / 1048576).toFixed(1), names }
}

function mkdirOf(dir) { mkdirSync(dir, { recursive: true }); return dir }
