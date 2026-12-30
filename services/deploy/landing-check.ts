// Does zahynailo.dev's "/" hold everything its first view asks for (#2288)? Reads an assembled folder (deploy/dist,
// before the upload) or the live origin (after it), the way the page asks:
//
// - the page's own files: its stills, its script and its fonts;
// - the live view's code: from the two modules its record names (`data-view` on <html>, deploy/landing.ts), every
//   emitted asset a file names (`./<name>-<hash>.js`, `.wasm`, `.css`) and theirs, each answering with itself and not
//   the host's 404 page (#1500's stylesheets were left out of the landing's folder and the settings panel came unstyled);
// - the city: the release's manifest, the far model's landing cut (its pack, or its tiles), and the bay's road marks,
//   kerbs and landmarks, each asked as page/stored.ts asks, on the page and in every worker alike: the `.br` copy
//   first, the plain address when there is none. A binary file must answer as its copy (#974 moved the far tiles into
//   a worker that never saw the landing's own `.gz` copies: every far tile 404'd until the page gave up, ~75 s);
// - the radio's list, and the eggs' lists, when the page has the eggs' media.
//
//   node landing-check.ts <folder>
//   node landing-check.ts <https://origin> [<folder just deployed there>]
//
// With the folder, a live check first waits until "/" names that folder's view: for some seconds after a deploy
// the edge can still give the page before it, whose assets are gone (a good deploy of 2026-12-22 was rolled back so).
//
// Node's own modules only (publish.sh runs it from this folder). Exits 1 on any miss, listing them.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Emitted assets as the bundles name them (sf/bundle.mjs: `[name]-[hash]` and the hashed stylesheets). */
const ASSET = /["'`(]\.\/([A-Za-z0-9_.-]+-[0-9a-f]{8}\.(?:js|wasm|css))(?![A-Za-z0-9_.-])/g
/** What page/stored.ts asks for as a copy first, and what must come only as one. */
const STORED = /^(?:releases|bay)\//
const BINARY = /\.(bay|far|bin|pack)$/
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' }

/** What a reader of an origin answers for a path. `text` gives the body of one that was asked to be read. */
export interface Answer { status: number; type: string; text(): Promise<string> }
export interface Host { name: string; get(path: string, read?: boolean): Promise<Answer> }
/** What one `fetch` gave, or that it failed: status 0, with no body. */
type Reply = Pick<Response, 'status' | 'headers'> & Partial<Pick<Response, 'text' | 'body'>>
/** The live view's record, as far as it is asked of here (engine/sf/landing.mjs writes it). */
interface ViewRecord { script?: string; extras?: string; realm?: { packs?: { landing?: string } } }
/** The parts of a release's pointer and manifest that name what is asked for. */
interface Pointer { manifest?: string }
interface LandingManifest { far?: { landing?: { tiles?: Record<string, { path: string }> } } }

/** A reader of a folder laid out as the origin's root: `get(path)` answers `{ status, type, text() }`. A caller that
 * will call `text()` asks with `get(path, true)`: a live origin keeps only those bodies, and only of a 200. */
export function folderHost(dir: string): Host {
  const root = resolve(dir)
  return {
    name: root,
    async get(path: string) {
      const file = join(root, path.replace(/^\//, '').replace(/(^|\/)$/, '$1index.html'))
      if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return { status: 404, type: 'text/html', text: async () => '' }
      return { status: 200, type: TYPES[extname(file)] ?? 'application/octet-stream', text: async () => readFileSync(file, 'utf8') }
    },
  }
}

/** A reader of a live origin, asking a missing file again a few times while a new deploy reaches the edge. Every
 * body is read or cancelled here: one left open holds its socket, and Node with it, ~100 s past the last check. */
export function originHost(origin: string, { tries = 4, wait = 3000 }: { tries?: number; wait?: number } = {}): Host {
  return {
    name: origin,
    async get(path: string, read = false) {
      for (let i = 1; ; i++) {
        const r: Reply = await fetch(new URL(path, origin), { headers: { 'Cache-Control': 'no-cache' } }).catch(() => ({ status: 0, headers: new Headers() }))
        const keep = read && r.status === 200
        const body = keep ? await r.text!() : ''
        if (!keep) await r.body?.cancel().catch(() => {})
        if (r.status === 200 || i >= tries) return { status: r.status, type: r.headers.get('content-type') ?? '', text: async () => body }
        await new Promise((ok) => setTimeout(ok, wait))
      }
    },
  }
}

/** `fn` over `items`, at most `limit` at once; the answers in the items' order. */
async function pooled<Item, Out>(items: Item[], fn: (item: Item) => Promise<Out>, limit = 8): Promise<Out[]> {
  const out = Array<Out>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]) }
  }))
  return out
}

/** The live view's record a page names (deploy/landing.ts), by its address: the code's and the city's names are in it, so another build is another record. */
const viewOf = (page: string) => /<html[^>]*\sdata-view="(\/view-[0-9a-f]+\.json)"/.exec(page)?.[1]
async function frontOf(host: Host) {
  const front = await host.get('/', true)
  return front.status === 200 ? await front.text() : ''
}

/** Checks `host`; answers `{ ok, lines }`, one line a check. `deployed`: a reader of the folder just deployed to it,
 * whose page is waited for (`tries` times, `wait` ms apart) before anything that page asks for is checked. */
export async function checkLanding(host: Host, { deployed, tries = 30, wait = 3000 }: { deployed?: Host | ''; tries?: number; wait?: number } = {}): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [], misses: string[] = []
  const note = (ok: boolean, what: string) => { lines.push(`${ok ? 'ok  ' : 'MISS'} ${what}`); if (!ok) misses.push(what) }
  const answers = (a: { status: number; type: string }) => a.status === 200 && !/^text\/html/.test(a.type)

  const wanted = deployed && viewOf(await frontOf(deployed))
  let page = await frontOf(host)
  for (let i = 1; wanted && viewOf(page) !== wanted && i < tries; i++) {
    await new Promise((ok) => setTimeout(ok, wait))
    page = await frontOf(host)
  }
  const at = viewOf(page)
  note(!!at, `/ names the live view's record${at ? ` (${at})` : ''}`)
  if (!at) return { ok: false, lines }
  if (deployed) note(at === wanted, `/ is the page just deployed${at === wanted ? '' : `: it still names ${at}, not ${wanted}`}`)
  if (misses.length) return { ok: false, lines }

  const own = [...new Set([...page.matchAll(/["'(,\s](\/(?:home|blog|kit|fonts)\/[\w./@-]+\.(?:avif|webp|png|svg|js|css|woff2))/g)].map(([, path]) => path))]
  const ownMiss = (await pooled(own, async (path) => (answers(await host.get(path)) ? null : path))).filter(Boolean)
  note(own.some((path) => /\.avif$/.test(path)) && !ownMiss.length, `/ is the still, and every file it names answers: ${own.length}${ownMiss.length ? `; missing ${ownMiss.length}: ${ownMiss.slice(0, 6).join(', ')}` : ''}`)

  const recordAnswer = await host.get(at, true)
  // The build's own records, from the origin that is being checked: each name is tested before it is asked for.
  const record: ViewRecord | null = answers(recordAnswer) ? JSON.parse(await recordAnswer.text()) : null
  const entries = [record?.script, record?.extras].map((path) => /^\/assets\/([\w.-]+-[0-9a-f]{8}\.js)$/.exec(path ?? '')?.[1])
  note(!!record?.realm && entries.every(Boolean), `the record holds the realm and names the view's two modules`)
  if (!record?.realm || !entries.every(Boolean)) return { ok: false, lines }

  // ── The code ──
  const seen = new Set(entries as string[]), missing: string[] = []
  // A wave at a time: what a wave's files name is the next one, so the order never depends on who answered first.
  for (let wave = entries as string[]; wave.length;) {
    const got = await pooled(wave, async (file: string) => {
      const a = await host.get(`/assets/${file}`, file.endsWith('.js'))
      if (!answers(a)) return { miss: `${file} (${a.status} ${a.type})` }
      return { text: file.endsWith('.js') ? await a.text() : '' }
    })
    wave = []
    for (const { miss, text = '' } of got) {
      if (miss) missing.push(miss)
      for (const [, name] of text.matchAll(ASSET)) if (!seen.has(name)) { seen.add(name); wave.push(name) }
    }
  }
  const css = [...seen].filter((f) => f.endsWith('.css')).length
  note(!missing.length, `every asset the landing's code names answers: ${seen.size} files, ${css} stylesheets${missing.length ? `; missing ${missing.length}: ${missing.slice(0, 6).join(', ')}` : ''}`)

  // ── The city, asked as page/stored.ts asks ──
  const stored = async (path: string): Promise<string> => {
    if (STORED.test(path)) {
      const copy = await host.get(`/${path}.br`)
      if (answers(copy)) return 'copy'
      if (BINARY.test(path)) return `no .br copy (${copy.status})`
    }
    const plain = await host.get(`/${path}`)
    return answers(plain) ? 'plain' : `missing (${plain.status} ${plain.type})`
  }
  const pointerAnswer = await host.get('/current.json', true)
  const pointer: Pointer | null = answers(pointerAnswer) ? JSON.parse(await pointerAnswer.text()) : null
  note(!!pointer?.manifest, `/current.json names the release${pointer?.manifest ? ` (${pointer.manifest})` : ''}`)
  const realm = record.realm
  if (pointer?.manifest) {
    const rel = pointer.manifest.replace(/\/[^/]+$/, '')
    const how = await stored(pointer.manifest)
    note(how === 'copy' || how === 'plain', `${pointer.manifest}: ${how}`)
    let manifest: LandingManifest | null = null
    if (how === 'plain' || how === 'copy') {
      const plain = await host.get(`/${pointer.manifest}`, true)
      if (answers(plain)) manifest = JSON.parse(await plain.text())
    }
    const cut = realm?.packs?.landing ? [`${rel}/${realm.packs.landing}`] : Object.values(manifest?.far?.landing?.tiles ?? {}).map((t) => `${rel}/${t.path}`)
    note(cut.length > 0, `the far model's landing cut is listed (${realm?.packs?.landing ? 'one pack' : `${cut.length} tiles`})`)
    const cutMiss: string[] = []
    for (const path of cut) { const h = await stored(path); if (h !== 'copy') cutMiss.push(`${path}: ${h}`) }
    if (cut.length) note(!cutMiss.length, `the far model's landing cut comes as its .br copy${cutMiss.length ? `; ${cutMiss.length} not: ${cutMiss.slice(0, 4).join(', ')}` : ''}`)
  }
  for (const path of ['bay/marks.bin', 'bay/kerbs.bin', 'bay/landmarks.bin']) {
    const h = await stored(path)
    note(h === 'copy', `${path}: ${h}`)
  }

  // ── The radio's list and the eggs' ──
  note(answers(await host.get('/radio.json')), '/radio.json answers')
  if (/<body[^>]*\sdata-egg-media/.test(page)) {
    for (const path of ['/eggs/lockers.json', '/eggs/memes.json']) note(answers(await host.get(path)), `${path} answers`)
  }
  return { ok: !misses.length, lines }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [where, folder] = process.argv.slice(2)
  if (!where) { console.error('usage: node landing-check.ts <folder> | <https://origin> [<folder just deployed there>]'); process.exit(2) }
  const host = /^https?:\/\//.test(where) ? originHost(where) : folderHost(where)
  const { ok, lines } = await checkLanding(host, { deployed: folder && folderHost(folder) })
  console.log(`landing-check ${host.name}`)
  for (const l of lines) console.log(`  ${l}`)
  if (!ok) { console.log('landing-check: the landing misses files it asks for (#2288)'); process.exit(1) }
  console.log('landing-check: all answered')
}
