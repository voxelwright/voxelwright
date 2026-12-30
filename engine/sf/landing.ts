// The landing's folder (#708, #2288): what zahynailo.dev's live view (places/sf/landing/view.ts) needs to draw the
// realm's first view, and nothing else, laid out as at that site's root, where deploy/landing.ts puts it beside the
// site's own page. The page is the site's (services/site/generator/home.ts) and whole without any of this.
//
// - `view-<hash>.json`: the view's module and the realm's record without what only the game reads (kept things, street
//   life, cars, the packs of names and life). The page is given its name and asks for it once it has shown itself.
// - The code: the view's bundle and every file it reaches (its chunks, the workers it starts, the core), found by
//   following each `./<name>.js|wasm` a file names.
// - The city: the release's pointer and manifest, the tiles the sectors the view sees (page/landing-view.ts) read and
//   those the page's core asks round the eye, the far model's landing cut, and the names of the squares the view
//   sees; the road's marks and kerbs only from the street graphs of those squares (the squares they cover go in the
//   record, as for the realm).
// - The place's rules with, of the release's generated buildings, those the view can see: the whole city's are 12 MB.
// - The radio: the stations' tracks, and radio.json that lists them. The page plays them; the view has no sound.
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
import { kerbsBytesIn } from './kerbs.ts'
import { rulesFile } from './place-rules.ts'
import { BUILDING_INPUTS } from '../page/building-inputs.ts'
import { buildSubsetHse, parseHousePack } from './far/houses-tile.ts'
import { marksBytes, marksIn, squaresBytes } from './marks.ts'
import { unseen } from '../page/landing-view.ts'
import { place } from '../runtime/utm.ts'
import type { LandingScripts } from './bundle.ts'
import type { CityLandmark } from './landmark-tiles.ts'
import type { Box, ReleasePointer } from './place-rules.ts'
import type { WholeManifest } from './shapes.ts'

/** What of the realm's record (sf/build.ts makes it, page/local.ts reads it) the landing reads or changes. All of it goes through here, for VIEW_READS to pick from. */
export interface LandingRealm {
  arrive: { at: readonly [x: number, y: number, z: number] }
  pinned?: object
  bay?: object
  /** The packs' names, and the path of the landing's own. */
  packs?: { landing?: string }
}
/** What writeLanding is given; its comment says what each is. */
export interface LandingSources {
  out: string
  realm: LandingRealm
  scripts: LandingScripts
  pointer: ReleasePointer
  manifest: WholeManifest
  graphs: string
  brCache?: string | null
  quality?: number
}
/** page/sound/ai/manifest.json, of which the radio's stations are read. */
interface SoundManifest { stations: { id: string; name: string; tracks: { title: string; file: string }[] }[] }

/** The world's boxes (world.ts, main.ts `levels` and `grid` on a desk): how many, the sectors a side of each, their cells. */
const LEVELS = 9, GRID = 16, SIDE = 64
/** What the page's own core asks round the eye whatever it sees, per level of tiles (bay.ts `near`, a desk's). */
export const CORE_NEAR = [2000, 4000, 8000]
/** How far round the arrival (cells) the road's marks, kerbs and names are kept, where the view sees: as box 4 of cells. */
export const GRAPH_REACH = 10400
/**
 * How near the arrival (cells) a landmark stands that is drawn from its own model: any by the first streets, and past them
 * only one the first picture shows lit (`landing: 'far'`: the tall tower's crown). The rest of the skyline is the
 * far model's, landmarks and all: the bridges', the bayfront's and the piers' models are 2.2 MB and change no pixel here.
 */
const LANDMARK_REACH = { near: 12000, far: 20000 }
/** Whether the landmark `hero` (bay/heroes.json), `away` cells from the arrival, is drawn from its own model. */
export const landmarkShown = (hero: Pick<CityLandmark, 'landing'>, away: number) => away < (hero.landing === 'far' ? LANDMARK_REACH.far : LANDMARK_REACH.near)
/** The folders whose files page/stored.ts asks for as their stored Brotli copy first (its `STORED`). */
const STORED = /^(?:releases|bay)\//
/** The binary files kept only as their Brotli copy when they have one (deploy/assemble.ts `BROTLI_ONLY_BINARY`). */
const BINARY = /\.(bay|far|bin|pack)$/
/** What of the realm's record the view reads (local.ts, bay.ts, view.ts): anything new in it stays the game's until it is named here. */
const VIEW_READS = new Set(['id', 'name', 'world', 'release', 'pinned', 'arrive', 'upright', 'fov', 'roll', 'air', 'far', 'signs', 'bay', 'packs', 'rules', 'commit', 'proto'])

/** A 1 km square's key (`542.7_4173.5`, UTM km) to its box in cells, as bay.ts `squareBox`. */
const squareBox = (square: string): Box => {
  const [e, n] = square.split('_').map(Number)
  const x0 = Math.round((e * 1000 - 500000) * 10), z1 = Math.round((4250000 - n * 1000) * 10)
  return [x0, z1 - 10000, x0 + 10000, z1]
}
const within = (box: Box, x: number, z: number, reach: number) => x + reach >= box[0] && x - reach <= box[2] && z + reach >= box[1] && z - reach <= box[3]

/**
 * Every asset a bundled file names as `./<file>` beside it (its chunks, the workers it starts, the core, the brotli
 * decoder, its stylesheets: #2288, the page's CSS left the bundle in #1500 and the landing went without it), and
 * theirs, from `start`. A name that is not in `assetDir` is not an asset (a word in a string); `.js` files are followed.
 */
export function reached(assetDir: string, start: string) {
  const seen = new Set([start]), todo = [start]
  while (todo.length) {
    const file = todo.pop()!, text = readFileSync(join(assetDir, file), 'utf8')
    for (const [, name] of text.matchAll(/["'`(]\.\/([A-Za-z0-9_.-]+\.[A-Za-z0-9]+)(?![A-Za-z0-9_.-])/g)) {
      if (seen.has(name) || !existsSync(join(assetDir, name))) continue
      seen.add(name)
      if (name.endsWith('.js')) todo.push(name)
    }
  }
  return [...seen].sort()
}

/** A bundle of landmarks (core/src/landmarks.rs `LNDB`) with only those whose id is in `ids`. */
export function landmarksOf(bundle: Buffer, ids: ReadonlySet<number>) {
  if (bundle.readUInt32LE(0) !== 0x42444e4c) throw new Error('landmarks.bin is not a bundle of landmarks')
  const kept: Buffer[] = []
  let at = 16
  for (let i = 0; i < bundle.readUInt32LE(8); i++) {
    const end = at + 4 + bundle.readUInt32LE(at)
    if (ids.has(bundle.readUInt32LE(at + 12))) kept.push(bundle.subarray(at, end))
    at = end
  }
  const head = Buffer.from(bundle.subarray(0, 16))
  head.writeUInt32LE(kept.length, 8)
  return Buffer.concat([head, ...kept])
}

/**
 * The landing's way of writing a file at `path` under `dest` (#2288): under releases/ and bay/ beside its stored
 * Brotli copy where Brotli makes it smaller, and a binary one only as that copy, as voxels.world's deploy has them
 * (page/stored.ts reads either). `brCache` is the build's folder of copies by content (sf/build.ts `CACHE`), so a tile
 * the realm compresses too is compressed once; `quality` is the build's.
 */
export function putLandingFile(dest: string, path: string, body: string | Uint8Array, { brCache = null, quality = 11 }: Pick<LandingSources, 'brCache' | 'quality'> = {}) {
  const to = join(dest, path)
  mkdirSync(dirname(to), { recursive: true })
  const copy = STORED.test(path) ? brotliCopy(body, brCache, quality) : null
  if (copy && copy.length < body.length) {
    writeFileSync(`${to}.br`, copy)
    if (BINARY.test(path)) return
  }
  writeFileSync(to, body)
}

/** How far past its ground (cells) a generated building's cornices, stairs and shadow are still its own. */
const HOUSE_REACH = 100
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/**
 * A place's rules with those of a release's generated buildings (`city`, its pack) behind them whose ground `sees`
 * ([x0, z0, x1, z1] in cells) has some of, each as it is there. Returns {rules, houses}: the file, and what its page
 * holds the end of it to (page/bay/packs.ts), with the pack they are `of`.
 */
export function rulesSeen(rules: Uint8Array, city: Uint8Array, sees: (box: Box) => boolean) {
  const pack = parseHousePack(city), kept: number[] = []
  for (let i = 0; i < pack.count; i++) {
    const [x0, z0, x1, z1] = pack.spans.subarray(i * 4, i * 4 + 4)
    if (sees([x0 - HOUSE_REACH, z0 - HOUSE_REACH, x1 + HOUSE_REACH, z1 + HOUSE_REACH])) kept.push(i)
  }
  if (!kept.length) throw new Error('the first view sees none of the generated buildings')
  const cut = buildSubsetHse(pack, kept)
  return { rules: Buffer.concat([rules, cut]), houses: { bytes: cut.length, sha256: sha256(cut), of: sha256(city) }, count: kept.length }
}

function brotliCopy(body: string | Uint8Array, brCache: string | null, quality: number) {
  const cached = brCache && join(brCache, `${createHash('sha256').update(body).update(`q${quality}`).digest('hex')}.br`)
  if (cached && existsSync(cached)) return readFileSync(cached)
  const copy = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
  if (cached) {
    mkdirSync(brCache!, { recursive: true })
    const part = `${cached}.${process.pid}.part`
    writeFileSync(part, copy)
    renameSync(part, cached)
  }
  return copy
}

/**
 * Writes `<out>/landing/` from the realm's build in `out`. `realm` is the record in its page,
 * `scripts` the file names under assets/ of the view and of what is found in it, `pointer` and `manifest` the release's, `graphs` the city run's
 * street graphs. Says what it wrote.
 */
export function writeLanding({ out, realm, scripts, pointer, manifest, graphs, brCache = null, quality = 11 }: LandingSources) {
  const dest = join(out, 'landing')
  rmSync(dest, { recursive: true, force: true })
  // (What it keeps of the files rebuilt buildings are bound to, by digest: its page takes these and no others, page/bay/packs.ts.)
  const cut: Record<string, string> = {}
  const put = (path: string, body: string | Uint8Array) => {
    if (path.startsWith('bay/') && (BUILDING_INPUTS as readonly string[]).includes(path.slice(4))) cut[path.slice(4)] = createHash('sha256').update(body).digest('hex')
    putLandingFile(dest, path, body, { brCache, quality })
  }
  const copy = (from: string, path: string) => put(path, readFileSync(from))
  const [ax, , az] = realm.arrive.at
  // What the view sees (page/landing-view.ts), from the far model's wedge; without one, all round.
  const wedge = manifest.far?.wedge
  const sees = (box: Box) => !wedge || !unseen(wedge, box[0], box[1], box[2], box[3])

  // ── The code ──
  const assetDir = join(out, 'assets'), code = [...new Set(Object.values(scripts).flatMap((file) => reached(assetDir, file)))].sort()
  for (const f of code) copyFileSync(join(assetDir, f), join(mkdirOf(join(dest, 'assets')), f))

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
    put('bay/kerbs.bin', kerbsBytesIn(near, { release: join(out, 'sf', dirname(pointer.manifest)) }))
    // (Its far model is the landing's cut alone, so no landmark's own far tile either.)
    realm = { ...realm, bay: { ...realm.bay, far: undefined, marksSquares: Buffer.from(squares).toString('base64') } }
  } finally {
    rmSync(near, { recursive: true, force: true })
  }
  for (const f of ['heroes.json', 'bridges.bin', 'tunnels.bin']) copy(join(out, 'bay', f), `bay/${f}`)
  let rules = readFileSync(join(out, 'bay', rulesFile(pointer)))
  // (A trial's rules hold others than its release's, and go whole.)
  if (manifest.houses && !pointer.trial) {
    const seen = rulesSeen(rules, readFileSync(join(out, 'sf', dirname(pointer.manifest), manifest.houses.path)), sees)
    rules = seen.rules
    pointer = { ...pointer, rulesSha256: sha256(rules) }
    realm = { ...realm, pinned: { ...realm.pinned, rulesSha256: pointer.rulesSha256 }, bay: { ...realm.bay, houses: seen.houses } }
    console.log(`  the landing's buildings: ${seen.count} of ${manifest.houses.houses}, ${seen.houses.bytes} bytes`)
  }
  put(`bay/${rulesFile(pointer)}`, rules)
  const heroes: CityLandmark[] = JSON.parse(readFileSync(join(out, 'bay/heroes.json'), 'utf8'))
  const shown = heroes.filter((h) => { const p = place(...h.at); return landmarkShown(h, Math.hypot(p.x - ax, p.z - az)) })
  put('bay/landmarks.bin', landmarksOf(readFileSync(join(out, 'bay/landmarks.bin')), new Set(shown.map((h) => h.sort))))

  if (manifest.buildings) realm = { ...realm, bay: { ...realm.bay, cut } }

  // ── The city: the pointer, the manifest, the tiles and names round the arrival, the far model's landing cut ──
  const rel = dirname(pointer.manifest), from = join(out, 'sf', rel)
  // A rebuilt city already has its new manifest, but sf/current.json still names the survey until the
  // offline inventory is written. Give this cut the same pin as its page, without a download of the whole city.
  if (manifest.buildings) put('current.json', JSON.stringify(realm.pinned) + '\n')
  else copy(join(out, 'sf/current.json'), 'current.json')
  copy(join(from, 'manifest.json'), `${rel}/manifest.json`)
  // The tiles: each one a sector the view sees reads (the world's columns, as worker.ts asks bay.ts `need`: the finest
  // tiles for cells up to 8, the next for 16, the coarsest past; a finest tile's neighbours within 96 cells too), every
  // box sector by sector a box and a sector round the eye's, and what the page's core asks round the eye.
  const keys = new Set<string>()
  const keysOf = (x0: number, z0: number, x1: number, z1: number, t: number) => {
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

  // ── Beside the page: the credits, the eggs ──
  copy(join(out, 'sf/CREDITS.txt'), 'CREDITS.txt')
  if (existsSync(join(out, 'sf/eggs'))) cpSync(join(out, 'sf/eggs'), join(dest, 'eggs'), { recursive: true })

  // ── The radio: its stations' tracks and their list, played by the page itself (services/site/static/home/home.ts) ──
  const sounds = join(out, 'page/sound/ai')
  if (existsSync(join(sounds, 'manifest.json'))) {
    const { stations }: SoundManifest = JSON.parse(readFileSync(join(sounds, 'manifest.json'), 'utf8'))
    for (const s of stations) for (const t of s.tracks) copy(join(sounds, t.file), t.file)
    put('radio.json', JSON.stringify(stations.map((s) => ({ id: s.id, name: s.name, tracks: s.tracks.map((t) => ({ title: t.title, file: `/${t.file}` })) }))))
  }

  // ── What the page is told ──
  const record = Object.fromEntries(Object.entries(realm).filter(([k]) => VIEW_READS.has(k)))
  if (realm.packs) record.packs = Object.fromEntries(Object.entries(realm.packs).filter(([k]) => k === 'dir' || k === 'landing'))
  const told = JSON.stringify({ script: `/assets/${scripts.view}`, extras: `/assets/${scripts.extras}`, realm: record })
  const name = `view-${createHash('sha256').update(told).digest('hex').slice(0, 12)}.json`
  writeFileSync(join(dest, name), told)

  let files = 0, bytes = 0
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const at = join(d, e.name); if (e.isDirectory()) walk(at); else { files++; bytes += statSync(at).size } } }
  walk(dest)
  return { files, mb: (bytes / 1048576).toFixed(1), code: code.length, tiles, tileMb: (tileBytes / 1048576).toFixed(1), names }
}

function mkdirOf(dir: string) { mkdirSync(dir, { recursive: true }); return dir }
