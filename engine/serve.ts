// The engine's page server (#140, decomposed in #1500). It serves the page's TypeScript with the types taken out
// (Node's own stripper via http-util.ts's bounded cache, so there is no bundler and a visit always runs what is on
// disk), and delegates Studio, Workbench, Bay/Release, and shared-world routes to engine/serve/*.ts.
//
//   node serve.ts [--port 5740] [--reports ~/.village/engine/reports.jsonl] [--inbox ~/.village/engine/inbox] [--world file] [--realms dir] [--idle 300]
//                  [--release <folder or address of a current.json>] [--release-cache dir] [--arrive x,y,z,yaw]
//                  [--mends minutes] [--anchor-regen-ttl seconds] [--anchor-regen-cells 256] [--anchor-compact-interval 60]
//
// It listens on this machine only. A phone reaches it through `tailscale serve`.
import { pageImports } from './build/page-paths.ts'
import { MAX_MARK_BYTES } from './page/wasm.ts'
import { createHash, randomUUID } from 'node:crypto'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, statSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { found as pluginsFound, swapChangedRealms, type RealmSwapped } from './plugins.ts'
import { foreign, named, tailnet } from './guard.ts'
import { text } from './text.ts'
import { arrival, ground as groundOf } from './ground.ts'
import { createInboxRoutes, DEFAULT_INBOX } from './inbox.ts'
import { AnchorZoneManager, policyOf } from './anchor-zones.ts'
import { overlayClip, overlayDir, withRecordedOverlay } from './sound/packs/overlay.ts'
import { openTo } from './serve/open.ts'
import { MIME_TYPES, readJson, readStrippedTs, streamFile as streamFileWithHeaders, type HttpProblem, type StreamOptions } from './http-util.ts'
import { createStudioHandler } from './serve/studio.ts'
import { bustRelativeImports, createShaderHotswapHub, isValidHotswapToken } from './serve/shader-hotswap.ts'
import { createWorkbenchHandler } from './serve/workbench.ts'
import { createBayAssetsHandler } from './serve/bay-assets.ts'
import {
  ECHO, PLUGGED, TOPS_MOST, GUIDE, FACINGS, ID, RULE_ID,
  frame, recorded, changed,
} from './serve/protocol.ts'
import { createWorldHost } from './serve/world-host.ts'
import { apartFrom, bindRelease, releaseOf } from './serve/world-file.ts'
import { loaderMarkup } from './sf/loading-page.ts'
import type { AddressInfo } from 'node:net'
import type { SkyAsk } from './page/world-sky.ts'
import type { Ask, RealmKept, ThingKept } from './serve/asks.ts'
import type { AskSent } from './serve/protocol.ts'
import type { AnchorsKept, CoreBuild, CoreCounts, GroundWord, OpenWorld, PluginLoad, RealmOpened, Staged } from './serve/world-host.ts'
import type { createStudioBridge } from './studio/bridge.ts'

/** A realm of this server: `world` is null while it rests, and `closing` its world on the way to that. */
interface Realm extends RealmOpened {
  world: OpenWorld | null
  /** When it was last asked for, ms. */ used: number
  closing?: Promise<void> | null
  /** When its file was made, ms: looked up when first asked for. */ made?: number
}
/** A plugin as `GET /plugins` tells it: the version of each side, what rules may ask of it, and why it is not in. */
export interface PluginNow { name: string; world: string; page: string; does: string[]; error: string }
/** What `POST /plugins/look` answers: the plugins, and what each world that is awake took in (ms). */
export interface PluginsLooked { plugins: PluginNow[]; worlds: { realm: string; ms: number; loads: (PluginLoad & { name: string })[] }[]; ms: number }
/** What `POST /core/look` answers: the core this server runs now, how each world took it, and what their pages run. */
export interface CoreLooked { core: string; changed: boolean; error?: string; worlds: RealmSwapped[]; pages: (CoreCounts & { realm: string })[]; plugins?: PluginNow[] }
/** A tile on its way from the maker of tiles (`earth`). */
interface EarthAsk { promise: Promise<void>; yes: () => void; no: (why: Error) => void }
/** What a rule's maker could not do, as `gapKeep` keeps it: `rule` is '' where none was named. */
interface GapKept { at: string; by: string; wish: string; name: string; rule: string; where?: { at: number[]; facing: ThingKept['facing'] }; cannot: string[] }
/** The same as it is sent: nothing in it is checked yet. */
interface GapSent { by?: unknown; wish?: unknown; name?: unknown; rule?: unknown; where?: { at?: unknown; facing?: unknown } | null; cannot?: unknown }
/** A world that may not be opened (serve/world-file.ts): `why` is for whoever asked from a page. Any other error has none. */
interface NotOpened extends Error { why?: string }

const root = dirname(fileURLToPath(import.meta.url))
const recordedSound = process.argv.includes('--recorded-sound')
const arg = <F extends string | undefined>(name: string, fallback: F): string | F => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const port = Number(arg('port', '5740'))
const studioOn = process.argv.includes('--studio')
const workbenchOn = process.argv.includes('--workbench')
const workbenchDir = resolve(arg('workbench-dir', join(tmpdir(), 'vw-workbench')))
const studioPort = Number(arg('studio-port', '5764'))
let studioBridge: Pick<Awaited<ReturnType<typeof createStudioBridge>>, 'url' | 'secret' | 'close'> | null = null
const reports = arg('reports', join(homedir(), '.village', 'engine', 'reports.jsonl'))
const inboxDir = arg('inbox', DEFAULT_INBOX)

const TYPES: Record<string, string | undefined> = MIME_TYPES
/** A page that is its own origin's only reader may share memory with its workers and read a fine clock. */
const HEADERS = { 'Cache-Control': 'no-store', 'Pragma': 'no-cache', 'Expires': '0', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' }
const BODY_MOST = 2 << 20

const send = (res: ServerResponse, code: number, body: string | Uint8Array, type = 'text/plain; charset=utf-8', extra: Record<string, string> | null = null) => { res.writeHead(code, extra ? { ...HEADERS, ...extra, 'Content-Type': type } : { ...HEADERS, 'Content-Type': type }); res.end(body) }
const streamFile = (res: ServerResponse, fullPath: string, contentType: string, opts: Omit<StreamOptions, 'headers' | 'send'> = {}) => streamFileWithHeaders(res, fullPath, contentType, { ...opts, headers: HEADERS, send })
const handleInbox = createInboxRoutes(inboxDir, { send: (res: ServerResponse, code: number, body: string | Uint8Array, type?: string) => send(res, code, body, type), foreign })

const isLoopbackReq = (req: IncomingMessage) => {
  const reqHost = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
  const remote = req.socket?.remoteAddress
  const remoteOk = !remote || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  return !foreign(req) && remoteOk && ['127.0.0.1', 'localhost', '[::1]'].includes(reqHost)
}

/** Reads a bounded JSON object body from an HTTP request, returning null if already answered. */
async function readJsonBody(req: IncomingMessage, res: ServerResponse) {
  try {
    return await readJson(req, { limit: BODY_MOST, requireObject: true })
  } catch (e) {
    if ((e as HttpProblem | null)?.status === 413) { send(res, 413, 'too much'); return null }
    send(res, 400, (e as HttpProblem | null)?.message || 'not JSON')
    return null
  }
}

/** Keeps one report. The page sends JSON; the line kept adds when it came. */
async function report(req: IncomingMessage, res: ServerResponse) {
  const body = await readJsonBody(req, res)
  if (!body) return
  await mkdir(dirname(reports), { recursive: true })
  await appendFile(reports, JSON.stringify({ at: new Date().toISOString(), ...body }) + '\n')
  console.log(`report ${body.run ?? '?'} ${body.stage ?? ''} ${String((body.env as { ua?: unknown } | null | undefined)?.ua ?? '').slice(0, 80)}`)
  send(res, 200, '{"kept":true}', TYPES['.json'])
}

const { studioAsset } = createStudioHandler({ root, send })
const shaderHotswap = createShaderHotswapHub({ rootDir: root })
const { handleWorkbenchCharactersRoute, handleWorkbenchRoute } = createWorkbenchHandler({
  root, workbenchDir, studioOn, workbenchOn, send, readJsonBody, isLoopbackReq,
})

// ── The ground (#526) ────────────────────────────────────────────────────
const worldAsked = arg('world', '')
const CORE = join(root, 'page', 'core.wasm')
function coreOnDisk(): CoreBuild {
  const bytes = readFileSync(CORE)
  return { core: createHash('sha256').update(bytes).digest('hex'), bytes }
}
/** The core this server runs. On rebuilt buildings it is read as the release is, and is the one the release names or there is no server. (A server with no release and no world has none until it is first looked for: `coreLookNow` asks.) */
let activeBuild!: CoreBuild
/** The release every world here stands on, read once (ground.ts), or null: the generated town. */
const ground = arg('release', '') ? await groundOf(arg('release', ''), { cache: arg('release-cache', undefined), arrive: arrival(arg('arrive', '')), core: () => (activeBuild = coreOnDisk()).core }).catch((e: Error) => { console.error(e.message); process.exit(1) }) : null
if (ground && !ground.squares && !ground.remote) {
  const k = await import('./sf/kerbs.ts')
  const releaseDir = join(dirname(fileURLToPath(ground.pointer)), 'releases', ground.release)
  const graphs = process.env.VILLAGE_BAY_GRAPHS ?? k.cityGraphs(releaseDir, join(homedir(), '.village', 'engine', 'bay', 'sf-450-city', 'packs', 'graph'))
  if (!ground.bridges) {
    try { const b = await import('./sf/bridges.ts'); ground.bridges = b.bridgesBin() } catch (e) { console.error(`no surveyed bridges: ${(e as Error).message}: highways keep the bare-earth DEM`) }
  }
  try {
    const m = await import('./sf/marks.ts')
    let made = m.marksIn(graphs)
    try { made = m.underDecks(made, await m.coreDecks({ wasm: readFileSync(join(root, 'page', 'core.wasm')), bridges: ground.bridges ?? new Uint8Array(0), heroes: JSON.parse(readFileSync(join(root, 'sf', 'heroes.json'), 'utf8')) })) } catch (e) { console.error(`road marks with no decks over them: ${(e as Error).message}: streets under a bridge paint its deck`) }
    ground.marks = m.marksBytes(made); ground.squares = m.squaresBytes(made)
  } catch (e) { console.error(`no road marks from ${graphs}: ${(e as Error).message}: the world and its pages keep the bake's paint`) }
  if (!ground.kerbs) {
    try { ground.kerbs = k.kerbsBytesIn(graphs, { release: releaseDir }) } catch (e) { console.error(`no surveyed kerbs from ${graphs}: ${(e as Error).message}: sidewalks keep the bake's raster`) }
  }
}
if (ground?.marks && ground.marks.byteLength > MAX_MARK_BYTES) {
  if (ground.buildings) { console.error(`the road marks of release ${ground.release} are more than a core reads, and its buildings are bound to them`); process.exit(1) }
  console.warn('Road markings exceed the decoder limit, keeping coverage only')
  ground.marks = null
}
if (ground?.remote) {
  const bay = await import('./page/bay.ts')
  await bay.hold({ pointer: ground.pointer, read: ground.read, passed: ground.passed, heroes: [], squares: null,
    rules: ground.rules.buffer.slice(ground.rules.byteOffset, ground.rules.byteOffset + ground.rules.byteLength) })
  ground.listed = bay.listed
}
if (ground) console.log(`the ground is San Francisco, release ${ground.release.slice(0, 12)} (${ground.pointer}${ground.remote ? `, objects kept in ${ground.cache} once checked` : ''})`)

const GROUND_WAIT = Number(arg('ground-wait', '3000')), TILES_MOST = Number(arg('tiles-most', '16')), MOST = Number(arg('most', '8'))
const groundWord = (): GroundWord => ({ release: ground?.release ?? null, pointer: ground ? '/release/current.json' : null, arrive: ground ? { at: ground.arrive.at, yaw: ground.arrive.yaw, pitch: ground.arrive.pitch ?? 0 } : null })
const pageWith = (body: string | Buffer, core: string) => Buffer.from(body.toString('utf8').replace('</head>', `<script type="application/json" id="ground">${JSON.stringify({ ...groundWord(), core }).replace(/</g, '\\u003c')}</script>\n</head>`))

// ── Engine plugins (#264, plugins.ts) ───────────────────────────────────
const pluginsDir = arg('plugins', join(root, 'plugins'))
let plugins = pluginsFound(pluginsDir)
const plugged = new Map<string, PluginLoad>()
const guide = () => grounded(GUIDE).replace('%PLUGINS%', plugins.filter((p) => p.guide && !p.error && (p.world ? plugged.has(p.name) && !plugged.get(p.name)!.error : true)).map((p) => `${p.guide}\n`).join(''))

function grounded(words: string) {
  if (!ground) return words
  const [x, y, z] = ground.arrive.at.map(Math.round)
  return words.split('\n').map((line) => {
    if (line.startsWith('The town starts near')) return `This world is San Francisco at true size, from open data: release ${ground.release} (GET /world/ground). One arrives near x ${x}, y ${y}, z ${z}. Streets, buildings and hills are where they are in the city; ask what is where (at, look, tops) rather than guessing.`
    if (line.startsWith('Cars are parked along both kerbs')) return null
    if (line.startsWith('Residents of the town walk')) return `Nobody lives on its streets yet: there are no residents, only whoever is here (world.residents is empty).\nThe world holds the city's ground round where one arrives and round each of up to ${MOST} people here (a seat that has said nothing for 30 s is parked and holds none), and up to ${TILES_MOST} tiles of 250 m more for everything else (a question about a place nobody is at, a blast far off), the least lately asked let go first. Where the ground has not come within ${GROUND_WAIT / 1000} s, or the spare is used up, a question is answered 503 with why, and an ask is not done: an ask sent with "wait": true is answered 503 with why; any other is answered 202 and is simply not done. A change at a place where something asked before it was not done is not done either. Living things and actors where nobody is sleep until someone comes near.`
    return line.replace('get a body on the north pavement near the start', 'get a body near where one arrives')
  }).filter((line) => line !== null).join('\n')
}
const pluggedList = () => frame(PLUGGED, 0, Buffer.from(JSON.stringify({ list: plugins.filter((p) => p.page && !p.error).map((p) => ({ name: p.name, v: p.page })) })))
const pluginsNow = (): PluginNow[] => plugins.map((p) => ({ name: p.name, world: p.world, page: p.page, does: plugged.get(p.name)?.does ?? [], error: p.error || plugged.get(p.name)?.error || '' }))

let earthMaker: import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, import('node:stream').Readable, null> | null = null
const earthAsks = new Map<string, EarthAsk>()
function earth(ask: string): Promise<void> {
  if (!earthMaker) {
    earthMaker = spawn(join(homedir(), '.village', 'engine', 'bay', 'venv', 'bin', 'python'), [join(root, 'bay', 'earth.py'), 'serve'], { stdio: ['pipe', 'pipe', 'ignore'] })
    let rest = ''
    earthMaker.stdout.on('data', (d: Buffer) => {
      const lines = (rest + d).split('\n')
      rest = lines.pop()! // (A text split has at least one part.)
      for (const line of lines) { try { const r: { ask: string; error?: string } = JSON.parse(line), w = earthAsks.get(r.ask); earthAsks.delete(r.ask); if (r.error) w?.no(new Error(r.error)); else w?.yes() } catch { /* not an answer */ } }
    })
    const gone = () => { earthMaker = null; for (const w of earthAsks.values()) w.no(new Error('the maker of tiles stopped')); earthAsks.clear() }
    earthMaker.on('exit', gone)
    earthMaker.on('error', gone)
  }
  const waiting = earthAsks.get(ask)
  if (waiting) return waiting.promise
  const w = {} as EarthAsk // (All three are set on the next line.)
  w.promise = new Promise<void>((yes, no) => { w.yes = yes; w.no = no })
  earthAsks.set(ask, w)
  earthMaker.stdin.write(ask + '\n')
  return w.promise
}

const { handleCharacterOrWeaponRoute, handleBayAndReleaseRoute } = createBayAssetsHandler({
  root, ground, earth, send, streamFile,
})

let coreLooking: Promise<unknown> = Promise.resolve()
const coreLook = () => (coreLooking = coreLooking.then(coreLookNow, coreLookNow))
function pageUpdates() {
  const pages: CoreLooked['pages'] = []
  for (const r of realms.values()) {
    const counts = r.world?.coreStatus()
    if (counts) pages.push({ realm: r.id, ...counts })
  }
  return pages
}
async function coreLookNow(): Promise<CoreLooked> {
  const build = coreOnDisk(), now = build.core
  if (now === activeBuild?.core) {
    const pages = pageUpdates()
    if (pages.every(p => p.core === now)) return { core: now, changed: false, worlds: [], pages }
  }
  // What was done in a world bound to a release stays on the core it was done on: its kept edits are not replayed on another.
  // The answer says so itself too, since a server with no world has none to say it of.
  if (ground?.buildings && now !== activeBuild?.core) {
    const error = `not swapped: this server stays on the rebuilt buildings of release ${ground.buildings.slice(0, 12)} and the core it runs. See "Rebuilt buildings" in guide/hosting.md`
    console.error(`the core was ${error}`)
    return { core: activeBuild?.core ?? '', changed: false, error, worlds: [...realms.values()].filter((r) => r.world || r.id === HOME).map((r) => ({ realm: r.id, edits: 0, error })), pages: pageUpdates() }
  }
  const worlds = await swapChangedRealms(realms, build)
  if (worlds.some((w) => w.error)) return { core: activeBuild?.core ?? '', changed: false, worlds, pages: pageUpdates() }
  activeBuild = build
  const plugs = await pluginsLook()
  return { core: now, changed: true, worlds, pages: pageUpdates(), plugins: plugs.plugins }
}
async function pluginsLook(): Promise<PluginsLooked> {
  const began = performance.now()
  plugins = pluginsFound(pluginsDir)
  for (const name of [...plugged.keys()]) if (!plugins.some((p) => p.name === name)) plugged.delete(name)
  const worlds: PluginsLooked['worlds'] = []
  for (const r of realms.values()) if (r.world) { const t0 = performance.now(), loads = await r.world.plug(); worlds.push({ realm: r.id, ms: Number((performance.now() - t0).toFixed(1)), loads: loads.filter((l) => l.ms || l.error) }) }
  return { plugins: pluginsNow(), worlds, ms: Number((performance.now() - began).toFixed(1)) }
}

// ── Anchor zones (#226) ──────────────────────────────────────────────────
const regenTtl = Number(arg('anchor-regen-ttl', ''))
const ANCHORS = !process.argv.includes('--anchor-regen-ttl') ? null : policyOf({ enabled: true, regenTtlMs: regenTtl * 1000, maxCellsPerTick: Number(arg('anchor-regen-cells', '256')), compactIntervalMs: Number(arg('anchor-compact-interval', '60')) * 1000 })
if (ANCHORS && !(regenTtl > 0)) { console.error('--anchor-regen-ttl is how many seconds what is done outside an anchor zone is left before it is healed: a number over 0'); process.exit(1) }
if (ANCHORS && ground) { console.error('--anchor-regen-ttl does not work on a released ground (--release) yet'); process.exit(1) }
// Mending (#2447, mends.ts): how many minutes after it was made a hole in a shared world closes. On unless the server says 0, or heals by anchor zones.
const MENDS_AFTER = 12
const mendsAfter = Number(arg('mends', ANCHORS ? '0' : String(MENDS_AFTER)))
if (!(mendsAfter >= 0)) { console.error('--mends is how many minutes after it was made a hole closes, once nobody is near it: 0 for never'); process.exit(1) }
if (ANCHORS && mendsAfter) { console.error('--mends and --anchor-regen-ttl are two ways to heal a world: say one'); process.exit(1) }
const anchorsFile = (wf: string) => `${wf}.anchors.json`
const replace = (f: string, bytes: string | Uint8Array) => { writeFileSync(`${f}.part`, bytes); renameSync(`${f}.part`, f) }
function anchorsFor(wf: string): AnchorsKept | null {
  let kept: AnchorZoneManager | null = null
  try {
    if (existsSync(anchorsFile(wf))) kept = AnchorZoneManager.deserialize(readFileSync(anchorsFile(wf), 'utf8'))
    if (!ANCHORS && kept?.ephemeralCells) replace(anchorsFile(wf), JSON.stringify({ ...JSON.parse(kept.serialize()), cells: [] }))
  } catch (e) { console.error(`${anchorsFile(wf)} was not read (${(e as Error).message}): nothing heals in that world`); return null }
  return ANCHORS && { policy: ANCHORS, kept: kept?.serialize() ?? null }
}

// ── Static page & kit serving ────────────────────────────────────────────
async function file(res: ServerResponse, path: string, host = '', allowRecorded = false, realmId: string | null = null, hotswapToken: string | null = null) {
  const rel = normalize(path).replace(/^[/\\]+/, '')
  const { ok, enginePrefixed: isEnginePrefixed, repo: isRepoLayer } = openTo(rel)
  if (!ok) return send(res, 404, 'not here')
  const fullPath = rel.startsWith('plugins')
    ? join(pluginsDir, rel.slice(8))
    : isEnginePrefixed
      ? join(root, rel.slice(7))
      : isRepoLayer
        ? join(root, '..', rel)
        : join(root, rel)
  if (extname(rel) === '.ts') {
    let code: string
    try { code = await readStrippedTs(fullPath) } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT' || (e as NodeJS.ErrnoException | null)?.code === 'EISDIR' || (e as NodeJS.ErrnoException | null)?.code === 'ENOTDIR') return send(res, 404, 'not here')
      return send(res, 500, `${rel}: ${(e as Error).message}`)
    }
    const rewritten = isRepoLayer ? pageImports(code) : code
    const finalCode = hotswapToken && rel.startsWith('page/') ? bustRelativeImports(rewritten, hotswapToken) : rewritten
    return send(res, 200, finalCode, TYPES['.ts'])
  }
  let body: string | Buffer
  // On rebuilt buildings every page has the core the server started with, whatever is on the disk since.
  if (ground?.buildings && fullPath === CORE) body = activeBuild.bytes
  else try { body = await readFile(fullPath) } catch { return send(res, 404, 'not here') }
  if (allowRecorded && rel === join('page', 'sound', 'ai', 'manifest.json')) {
    // (JSON.parse reads the text of whatever it is given, and a Buffer's is its bytes as UTF-8.)
    body = JSON.stringify(withRecordedOverlay(JSON.parse(body as unknown as string)))
  }
  if (extname(rel) === '.html' && rel === join('page', 'index.html') && realms.size) body = pageWith(body, realms.get(realmId ?? HOME)?.world?.coreVersion ?? activeBuild.core)
  if (extname(rel) === '.html' && rel === join('page', 'index.html') && studioOn) {
    body = Buffer.from(body.toString('utf8').replace('</head>', '<meta name="vw-studio" content="1">\n</head>'))
  }
  if (extname(rel) === '.html') {
    const local = tailnet(host) ? ` https://${host}:* wss://${host}:*` : ''
    if (rel === join('page', 'loading.html')) body = Buffer.from(loaderMarkup(body.toString('utf8')))
    const loading = rel === join('page', 'loading.html') && /<script>([\s\S]*?)<\/script>/.exec(body.toString())
    const hash = loading ? ` 'sha256-${createHash('sha256').update(loading[1]).digest('base64')}'` : ''
    const extraConnect = (process.env.VW_CSP_CONNECT_EXTRA ?? '')
      .split(/\s+/)
      .filter((origin) => /^(?:https?|wss?):\/\/[^\s;'"]+$/.test(origin))
    const extraConnectPart = extraConnect.length ? ` ${extraConnect.join(' ')}` : ''
    const policy = [
      "default-src 'self'", "frame-ancestors 'self'", "base-uri 'none'", "object-src 'none'",
      `script-src 'self' 'wasm-unsafe-eval'${hash} https://www.youtube.com https://s.ytimg.com https://sdk.scdn.co https://js-cdn.music.apple.com`,
      "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: blob: https://i.ytimg.com http://127.0.0.1:* http://localhost:*", "media-src 'self' blob:", "worker-src 'self' blob:",
      "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://sdk.scdn.co",
      `connect-src 'self' data: blob:${extraConnectPart} http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*${local}`,
    ]
    res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES['.html'], 'Content-Security-Policy': policy.join('; ') })
    return res.end(body)
  }
  send(res, 200, body, TYPES[extname(rel)])
}

// ── The realms (#264) ────────────────────────────────────────────────────
const HOME = 'home'
/** The world's file: the one named, or on rebuilt buildings, where the dedicated server is told to keep those apart, the one of this release and core. */
let worldFile = worldAsked
if (process.argv.includes('--separate-building-worlds')) {
  // (One folder of realms for every city would be what the flag is there to prevent.)
  if (!worldAsked || process.argv.includes('--realms')) { console.error('--separate-building-worlds goes with --world, and keeps the realms of each world beside it: it takes no --realms'); process.exit(1) }
  if (ground?.buildings) {
    // Use the bytes already checked against this manifest, even if the file has changed since.
    try { worldFile = apartFrom(worldAsked, { release: ground.buildings, core: activeBuild.core }) } catch (e) { console.error((e as Error).message); process.exit(1) }
    console.log(`rebuilt buildings: their world is kept apart, and ${worldAsked} is not opened`)
  }
}
const realmsDir = arg('realms', worldFile ? `${worldFile.replace(/\.log$/, '')}.realms` : '')
const IDLE = Number(arg('idle', '300'))
/** The sky of home (serve/sky.ts): none, unless a dedicated server says it has one (server.ts `--sky`): '1', or what was asked of it. */
const SKY: SkyAsk | true | null = arg('sky', '') ? JSON.parse(arg('sky', '')) : null
const REALMS_MOST = 64, AWAKE_MOST = 16
const realms = new Map<string, Realm>()
/** The files this server opens, by realm: home's, then what its folder has. */
const kept = new Map<string, string>()
if (worldFile || realmsDir) {
  kept.set(HOME, worldFile || join(realmsDir, `${HOME}.log`))
  if (existsSync(realmsDir)) for (const name of readdirSync(realmsDir).sort()) {
    const id = name.replace(/\.log$/, '')
    if (name.endsWith('.log') && ID.test(id) && !kept.has(id) && kept.size < REALMS_MOST) kept.set(id, join(realmsDir, name))
  }
}
/**
 * Throws where a world's file was made on other buildings than these, or with another core of this server's
 * (serve/world-file.ts): asked of all of them before any is read, and of each as it is made or woken.
 */
const bind = (...files: string[]) => bindRelease(files, ground?.buildings ? { release: ground.buildings, core: activeBuild.core } : null)
try {
  // (The core is the very bytes the release was checked with and the worlds are run on below, not what is on the disk by
  // then. With no file kept there is nothing to bind, and its pages still have that one core: `file`, `coreLookNow`.)
  bind(...kept.values())
} catch (e) { console.error((e as Error).message); process.exit(1) }
function recordOf(f: string): RealmKept {
  let rec: RealmKept = { name: '', about: '' }
  if (!existsSync(f)) return rec
  const all = readFileSync(f)
  for (let at = 0; at + 12 <= all.length;) {
    const kind = all.readUInt32LE(at), size = all.readUInt32LE(at + 8), payload = all.subarray(at + 12, at + 12 + size)
    if (at + 12 + size > all.length) break
    if (kind === ECHO && payload.includes('"realm"')) { try { const ask: Ask = JSON.parse(payload.toString('utf8')); if (ask.realm) rec = changed(rec, ask.realm) } catch { /* not an ask */ } }
    at += 12 + size
  }
  return rec
}

const fineDir = worldFile ? join(dirname(worldFile), `${basename(worldFile).replace(/\.log$/, '')}.fine`) : realmsDir ? join(realmsDir, 'fine') : ''
const FINE_MOST = 16 << 20, FINE_A_MINUTE = 24, FINE_ALL = 512 << 20
const squeeze = promisify(gzip)
const staged = new Map<string, Staged>(), STAGE_BYTES = 64 << 20, STAGE_COUNT = 256, STAGE_TTL = 600_000
let stageBytes = 0
function forgetStage(key: string, commit: boolean) {
  const part = staged.get(key)
  if (!part) return
  if (commit && !existsSync(part.path)) {
    renameSync(part.path + '.stage', part.path)
    fineHeld += part.bytes
  } else unlinkSync(part.path + '.stage')
  staged.delete(key)
  stageBytes -= part.bytes
}
if (fineDir && existsSync(fineDir)) {
  for (const name of readdirSync(fineDir)) if (/^[a-f0-9]{64}\.gz\.stage$|^upload-[0-9a-f-]{36}\.tmp$/.test(name)) unlinkSync(join(fineDir, name))
}
setInterval(() => {
  for (const [key, part] of staged) if (part.until <= Date.now()) forgetStage(key, false)
}, 60_000).unref()

let fineTold = 0, fineSince = Date.now(), fineHeld = -1
const fineSize = () => { if (fineHeld < 0) { fineHeld = 0; try { for (const name of readdirSync(fineDir)) if (name.endsWith('.gz')) fineHeld += statSync(join(fineDir, name)).size } catch { /* no folder yet */ } } return fineHeld }
async function fineKeep(req: IncomingMessage, res: ServerResponse) {
  const now = Date.now()
  if (now - fineSince > 60_000) { fineSince = now; fineTold = 0 }
  if (++fineTold > FINE_A_MINUTE) return send(res, 429, 'too many: a look\'s cells are kept a few parts a minute')
  if (Number(req.headers['content-length']) > FINE_MOST) return send(res, 413, 'too much')
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) { size += chunk.length; if (size > FINE_MOST) return send(res, 413, 'too much'); parts.push(chunk) }
  const bytes = Buffer.concat(parts)
  if (!bytes.length || bytes.length % 2) return send(res, 400, 'a look\'s cells are 16-bit kinds')
  const keptHash = createHash('sha256').update(bytes).digest('hex'), path = join(fineDir, `${keptHash}.gz`)
  const isStranger = !!req.headers['x-world-stranger']
  if (!existsSync(path) && !staged.has(keptHash)) {
    const small = await squeeze(bytes)
    await mkdir(fineDir, { recursive: true })
    const tmp = join(fineDir, `upload-${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, small, { flag: 'wx' })
      if (!existsSync(path) && !staged.has(keptHash)) {
        if (fineSize() + stageBytes + small.length > FINE_ALL) return send(res, 507, 'no room for more looks')
        if (isStranger && (staged.size >= STAGE_COUNT || stageBytes + small.length > STAGE_BYTES)) return send(res, 507, 'the room for unplaced looks is full')
        renameSync(tmp, isStranger ? path + '.stage' : path)
        if (isStranger) {
          staged.set(keptHash, { path, bytes: small.length, until: Date.now() + STAGE_TTL })
          stageBytes += small.length
        } else fineHeld += small.length
      }
    } finally { if (existsSync(tmp)) unlinkSync(tmp) }
  }
  if (!isStranger) forgetStage(keptHash, true)
  send(res, 200, JSON.stringify({ kept: keptHash }), TYPES['.json'])
}
function fineSend(keptHash: string, res: ServerResponse, head = false) {
  const path = staged.has(keptHash) ? staged.get(keptHash)!.path + '.stage' : join(fineDir, `${keptHash}.gz`)
  if (head) { res.writeHead(existsSync(path) ? 200 : 404, HEADERS); return res.end() }
  let bytes: Buffer
  try { bytes = readFileSync(path) } catch { return send(res, 404, 'no look of that is kept here') }
  res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip', 'Cache-Control': 'max-age=31536000, immutable' })
  res.end(bytes)
}

/** How long the cars people had brought stay, and how many each may have a minute (--valet-left, --valet-idle: seconds; --valet-minute): rules/valet.ts has what they are if not said. */
const VALET = Object.fromEntries(['left', 'idle', 'minute'].map((k): [string, number] => [k, Number(arg(`valet-${k}`, 'NaN'))]).filter(([, v]) => v > 0))
const { open } = createWorldHost({
  HOME,
  getActiveBuild: () => activeBuild,
  getPlugins: () => plugins,
  pluginsDir, fineDir, ground, GROUND_WAIT, TILES_MOST, MOST,
  anchorsFor, anchorsFile, replace, send, HEADERS, BODY_MOST, valet: VALET,
  guide, groundWord, pluggedList, plugged, forgetStage, staged, STAGE_TTL, skyAsked: SKY, mendsAfter,
})

if (worldFile || realmsDir) {
  activeBuild ??= coreOnDisk()
  for (const [id, file] of kept) realms.set(id, { id, file, record: recordOf(file), world: null, used: id === HOME ? Date.now() : 0 })
  realms.get(HOME)!.world = open(realms.get(HOME)!) // (`kept` has home first.)
  setInterval(() => { for (const r of realms.values()) if (r.world?.idle && Date.now() - r.used > IDLE * 1000) rest(r) }, Math.min(10_000, IDLE * 250)).unref()
}
const rest = (r: Realm): Promise<void> => {
  const was = r.world
  r.world = null
  console.log(`the realm ${r.id} rests`)
  if (!was) return r.closing ?? Promise.resolve()
  const p = was.close().finally(() => { if (r.closing === p) r.closing = null })
  r.closing = p
  return p
}
async function awake(r: Realm): Promise<OpenWorld | null> {
  r.used = Date.now()
  if (r.world && !r.world.dead) return r.world
  if (r.world) await rest(r)
  else if (r.closing) await r.closing
  if (r.world && !r.world.dead) return r.world
  const up = [...realms.values()].filter((o) => o.world)
  if (up.length >= AWAKE_MOST) {
    const idlest = up.filter((o) => o.world!.idle && o.id !== HOME).sort((a, b) => a.used - b.used)[0]
    if (!idlest) return null
    await rest(idlest)
  }
  const start = () => {
    if (realms.get(r.id) !== r) return null
    if (r.world && !r.world.dead) return r.world
    if ([...realms.values()].filter(o => o.world).length >= AWAKE_MOST) return null
    bind(r.file)
    return (r.world = open(r))
  }
  const waking = coreLooking.then(start, start)
  coreLooking = waking.then(() => {}, () => {})
  return waking
}
const madeAt = (r: Realm) => { if (r.made === undefined) { try { r.made = Math.round(statSync(r.file).birthtimeMs) } catch { r.made = 0 } } return r.made }
const listed = (r: Realm) => ({ id: r.id, ...r.record, home: r.id === HOME, awake: !!r.world, pages: r.world?.readers ?? 0, made: madeAt(r) })
async function found(req: IncomingMessage, res: ServerResponse) {
  // (Taken for an object until the line below has seen that it is one. Its fields are checked by `recorded`, or here.)
  let b: AskSent['realm']
  try { b = await readJson(req, { limit: 1 << 16, requireObject: false }) as AskSent['realm'] } catch (e) {
    return send(res, (e as HttpProblem | null)?.status === 413 ? 413 : 400, (e as HttpProblem | null)?.status === 413 ? 'too much' : 'not JSON')
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return send(res, 400, 'a realm is {by, id, name, about, arrive, look, director}')
  const rec = recorded({ name: b.name, about: b.about, arrive: b.arrive, look: b.look, director: b.director })
  if (typeof rec === 'string') return send(res, 400, rec)
  if (!rec.name) return send(res, 400, 'a realm has a name')
  const id = b.id ?? rec.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  if (typeof id !== 'string' || !ID.test(id)) return send(res, 400, 'a realm has an id: lower-case letters, digits and dashes, up to 40')
  if (realms.has(id)) return send(res, 409, 'a realm of that id is already here')
  if (realms.size >= REALMS_MOST) return send(res, 409, `this server keeps at most ${REALMS_MOST} realms: take one out first`)
  const f = join(realmsDir, `${id}.log`)
  if (existsSync(f)) return send(res, 409, 'a file of that name is already there')
  mkdirSync(realmsDir, { recursive: true })
  try { bind(f) } catch (e) { if (!(e as NotOpened).why) throw e; console.error((e as NotOpened).message); return send(res, 409, (e as NotOpened).why!) }
  writeFileSync(f, frame(ECHO, 0, Buffer.from(JSON.stringify({ by: text(b.by, 24), realm: { about: '', ...rec } }))))
  realms.set(id, { id, file: f, record: recordOf(f), world: null, used: 0 })
  console.log(`the realm ${id} was made`)
  send(res, 201, JSON.stringify(listed(realms.get(id)!)), TYPES['.json'])
}
async function remove(r: Realm, res: ServerResponse) {
  if (r.id === HOME) return send(res, 409, 'home is not taken out')
  realms.delete(r.id)
  await rest(r)
  if (existsSync(r.file)) {
    const gone = join(dirname(r.file), 'gone', `${basename(r.file, '.log')}-${Date.now()}.log`)
    mkdirSync(dirname(gone), { recursive: true }); renameSync(r.file, gone)
    if (existsSync(anchorsFile(r.file))) renameSync(anchorsFile(r.file), anchorsFile(gone))
    if (existsSync(releaseOf(r.file))) renameSync(releaseOf(r.file), releaseOf(gone))
  }
  console.log(`the realm ${r.id} was taken out`)
  send(res, 200, '{"gone":true}', TYPES['.json'])
}

// ── What could not be done (#264, the workshop) ──────────────────────────
const GAPS_KEPT = 400, GAPS_A_MINUTE = 12
let gapsTold = 0, gapsSince = Date.now()
const gapsFile = (r: Realm) => `${r.file}.gaps.jsonl`
async function gapKeep(realm: Realm, req: IncomingMessage, res: ServerResponse) {
  const now = Date.now()
  if (now - gapsSince > 60_000) { gapsSince = now; gapsTold = 0 }
  if (++gapsTold > GAPS_A_MINUTE) return send(res, 429, 'too many: what could not be done is told a few times a minute')
  // (Taken for an object: anything else, null too, has no `cannot` and is turned away for that.)
  let b: GapSent
  try { b = await readJson(req, { limit: 1 << 15 }) as GapSent } catch (e) {
    return send(res, (e as HttpProblem | null)?.status === 413 ? 413 : 400, (e as HttpProblem | null)?.status === 413 ? 'too much' : 'not JSON')
  }
  const cannot = (Array.isArray(b?.cannot) ? b.cannot : []).map((l: unknown) => text(l, 300)).filter(Boolean).slice(0, 12)
  if (!cannot.length) return send(res, 400, 'what could not be done is cannot: a list of lines')
  const at = b.where?.at, where = Array.isArray(at) && at.length === 3 && at.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30) ? { at: at.map(Math.round), facing: FACINGS.includes(b.where!.facing as ThingKept['facing']) ? b.where!.facing as ThingKept['facing'] : 'north' } : undefined
  const line: GapKept = { at: new Date().toISOString(), by: text(b.by, 24) || 'someone', wish: text(b.wish, 4000), name: text(b.name, 60), rule: typeof b.rule === 'string' && RULE_ID.test(b.rule) ? b.rule : '', where, cannot }
  let keptLines: string[] = []
  try { keptLines = readFileSync(gapsFile(realm), 'utf8').split('\n').filter(Boolean) } catch { /* none yet */ }
  if (keptLines.length >= GAPS_KEPT * 2) writeFileSync(gapsFile(realm), keptLines.slice(-GAPS_KEPT).join('\n') + '\n')
  appendFileSync(gapsFile(realm), JSON.stringify(line) + '\n')
  send(res, 201, '{"kept":true}', TYPES['.json'])
}
function gapsAll() {
  const out: (GapKept & { realm: string })[] = []
  for (const r of realms.values()) {
    let lines: string[] = []
    try { lines = readFileSync(gapsFile(r), 'utf8').split('\n').filter(Boolean).slice(-GAPS_KEPT) } catch { continue }
    for (const l of lines) { try { out.push({ realm: r.id, ...JSON.parse(l) as GapKept }) } catch { /* truncated line */ } }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, GAPS_KEPT)
}

let topsAsked = 0, topsSince = Date.now()
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  if (!named(req.headers.host)) return send(res, 403, 'not by that name')
  const done = (p: Promise<unknown>) => p.catch((e: unknown) => { console.error(e); if (!res.headersSent) send(res, 500, 'failed') })
  if (url.pathname === '/plugins' && req.method === 'GET') return send(res, 200, JSON.stringify({ plugins: pluginsNow() }), TYPES['.json'])
  if (url.pathname === '/core/look' && req.method === 'POST') return foreign(req) ? send(res, 403, 'not from another site') : done(coreLook().then((r) => send(res, 200, JSON.stringify(r), TYPES['.json'])))
  const version = url.pathname === '/page/core.wasm' && url.searchParams.get('v')
  if (version && /^[a-f0-9]{64}$/.test(version)) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'GET or HEAD')
    if (version === activeBuild?.core) return send(res, 200, activeBuild.bytes, TYPES['.wasm'])
    for (const r of realms.values()) {
      const bytes = r.world?.coreBytes(version)
      if (bytes) return send(res, 200, bytes, TYPES['.wasm'])
    }
    return send(res, 410, 'core build retired')
  }
  if (url.pathname === '/plugins/look' && req.method === 'POST') return foreign(req) ? send(res, 403, 'not from another site') : done(pluginsLook().then((r) => send(res, 200, JSON.stringify(r), TYPES['.json'])))
  if (req.method === 'POST' && url.pathname === '/report') return foreign(req) ? send(res, 403, 'not from another site') : done(report(req, res))
  if (req.method === 'GET' && url.pathname === '/__dev/shader-events') {
    return isLoopbackReq(req) ? shaderHotswap.handleEvents(req, res) : send(res, 403, 'loopback only')
  }
  if (req.method === 'GET' && url.pathname === '/__dev/shader-status') {
    return isLoopbackReq(req) ? shaderHotswap.handleStatus(res) : send(res, 403, 'loopback only')
  }
  if (req.method === 'GET' && url.pathname === '/studio/bootstrap') {
    const reqHost = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
    if (foreign(req) || !['127.0.0.1', 'localhost', '[::1]'].includes(reqHost)) return send(res, 403, 'loopback only')
    if (studioBridge) return send(res, 200, JSON.stringify({ active: true, url: studioBridge.url, secret: studioBridge.secret }), TYPES['.json'])
    const statePath = join(homedir(), '.village', 'engine', 'studio', 'bridge-runtime.json')
    try {
      // (Another server's bridge wrote it, bridge.ts: `pid` is looked at before it is used.)
      const info: { url?: string; secret?: string; pid?: number } | null = JSON.parse(readFileSync(statePath, 'utf8'))
      if (info?.url && info?.secret && Number.isInteger(info?.pid)) {
        process.kill(info.pid!, 0)
        return send(res, 200, JSON.stringify({ active: true, url: info.url, secret: info.secret }), TYPES['.json'])
      }
    } catch { /* no running bridge */ }
    return send(res, 200, JSON.stringify({ active: false }), TYPES['.json'])
  }
  if (req.method === 'GET' && (url.pathname.startsWith('/characters/') || url.pathname.startsWith('/weapons/'))) {
    return void done(handleCharacterOrWeaponRoute(req, res, url))
  }
  if (url.pathname === '/workbench/characters' || url.pathname === '/workbench/characters/import') {
    return void done(handleWorkbenchCharactersRoute(req, res, url))
  }
  if ((studioOn || workbenchOn) && url.pathname.startsWith('/workbench/')) return void done(handleWorkbenchRoute(req, res, url))
  if (handleInbox(req, res, url)) return
  if (url.pathname === '/gaps' && req.method === 'GET') return foreign(req) ? send(res, 403, 'not from another site') : send(res, 200, JSON.stringify({ gaps: gapsAll() }), TYPES['.json'])
  if (url.pathname === '/realms' || url.pathname.startsWith('/realm/')) {
    if (!realms.size) return send(res, 404, 'no realms are kept here')
    if (foreign(req)) return send(res, 403, 'not from another site')
    if (url.pathname === '/realms') return req.method === 'GET' ? send(res, 200, JSON.stringify({ home: HOME, realms: [...realms.values()].map(listed) }), TYPES['.json']) : req.method === 'POST' ? done(found(req, res)) : send(res, 405, 'GET or POST')
  }
  const [, id, rest_] = /^\/realm\/([^/]+)(\/.*)?$/.exec(url.pathname) ?? []
  const route = id === undefined ? url.pathname : rest_ ?? ''
  if (id !== undefined || route.startsWith('/world/')) {
    const realm = realms.get(id ?? HOME)
    if (!realm) return send(res, 404, id === undefined ? 'no shared world is kept here' : 'no realm of that id is here')
    if (foreign(req)) return send(res, 403, 'not from another site')
    if (id !== undefined && route === '') return req.method === 'DELETE' ? done(remove(realm, res)) : req.method === 'GET' ? send(res, 200, JSON.stringify(listed(realm)), TYPES['.json']) : send(res, 405, 'GET or DELETE')
    if (!route.startsWith('/world/')) return send(res, 404, 'not here')
    if (req.method === 'POST' && route === '/world/core') return realm.world ? done(realm.world.reportCore(req, res)) : send(res, 409, 'realm asleep')
    if (req.method === 'POST' && route === '/world/gap') return done(gapKeep(realm, req, res))
    if (req.method === 'POST' && route === '/world/fine') return done(fineKeep(req, res))
    const fineAsked = /^\/world\/fine\/([0-9a-f]{64})$/.exec(route)
    if ((req.method === 'GET' || req.method === 'HEAD') && fineAsked) return fineSend(fineAsked[1], res, req.method === 'HEAD')
    return void done((async () => {
      let world: OpenWorld | null
      try { world = await awake(realm) } catch (e) { if (!(e as NotOpened).why) throw e; console.error((e as NotOpened).message); return send(res, 409, (e as NotOpened).why!) }
      if (!world) return send(res, 503, 'too many realms are awake: try again in a while')
      if (req.method === 'GET' && route === '/world/ground') return await world.ground(res)
      if (req.method === 'GET' && route === '/world/stream') return world.stream(res, Number(url.searchParams.get('from') ?? 0) | 0, url.searchParams.get('packed') === '1')
      if (req.method === 'POST' && route === '/world/ask') return await world.ask(req, res)
      if (req.method === 'POST' && route === '/world/here') return await world.here(req, res)
      if (req.method === 'POST' && route === '/world/act') return await world.act(req, res)
      if (req.method === 'POST' && route === '/world/pick') return await world.pick(req, res)
      if (req.method === 'POST' && route === '/world/valet') return await world.valet(req, res)
      if (req.method === 'POST' && route === '/world/drive') return await world.drive(req, res)
      if (req.method === 'POST' && route === '/world/passive') return await world.passive(req, res)
      const op = route.slice(7)
      if (req.method === 'POST' && ['join', 'walk', 'turn', 'say', 'leave'].includes(op)) return await world.body(req, 2048).then((b) => world.seat(op, b, res))
      if (req.method === 'GET' && (op === 'me' || op === 'around')) return await world.seat(op, Object.fromEntries(url.searchParams), res)
      if (req.method === 'GET' && route === '/world/at') return await world.at(url, res)
      if (req.method === 'GET' && route === '/world/look') return await world.look(url, res)
      if (req.method === 'GET' && route === '/world/tops') {
        const now = Date.now(), columns = Math.max(0, (Number(url.searchParams.get('x1')) - Number(url.searchParams.get('x0'))) * (Number(url.searchParams.get('z1')) - Number(url.searchParams.get('z0')))) || 0
        if (now - topsSince > 1000) { topsSince = now; topsAsked = 0 }
        if (columns <= TOPS_MOST && (topsAsked += columns) > TOPS_MOST * 2) return send(res, 429, 'too many columns asked after: wait a second')
        return await world.tops(url, res)
      }
      if (req.method === 'GET' && route === '/world/things') return world.things(url, res)
      if (req.method === 'GET' && route === '/world/rules') return await world.rules(url, res)
      if (req.method === 'GET' && route === '/world/realm') return world.realm(res)
      if (req.method === 'GET' && route === '/world/city') return await world.city(res)
      if ((req.method === 'GET' || req.method === 'POST') && route === '/world/sky') return await world.sky(req, res)
      if ((req.method === 'GET' || req.method === 'POST') && route === '/world/anchors') return await world.anchors(req, res)
      if ((req.method === 'GET' || req.method === 'POST') && route === '/world/mends') return isLoopbackReq(req) ? await world.mends(req, res) : send(res, 403, 'loopback only')
      const anchor = /^\/world\/anchors\/([a-z0-9][a-z0-9-]{0,39})$/.exec(route)
      if (req.method === 'DELETE' && anchor) return await world.anchors(req, res, anchor[1])
      if (req.method === 'POST' && route === '/world/social') return await world.social(req, res)
      if (req.method === 'GET' && route === '/world/minds') return world.minds(url, res)
      if (req.method === 'POST' && route === '/world/mind') return await world.mind(req, res)
      if (req.method === 'GET' && route === '/world/') return await world.guide(res)
      return send(res, 404, 'not here')
    })())
  }
  if (req.method === 'HEAD' && url.pathname === '/studio/audio/_static/catalog.json') {
    return void done(studioAsset(res, url))
  }
  if (req.method !== 'GET') return send(res, 405, 'GET or POST /report')
  const placeMatch = /^\/places\/([a-z0-9][a-z0-9-]{0,63})\/place\.json$/.exec(url.pathname)
  if (placeMatch) {
    return void done(readFile(join(root, '..', 'games', 'voxels-world', 'places', placeMatch[1], 'place.json')).then(
      (bytes) => send(res, 200, bytes, TYPES['.json']),
      () => send(res, 404, 'no such place manifest'),
    ))
  }
  if (handleBayAndReleaseRoute(req, res, url, done)) return
  const allowRecorded = recordedSound && req.method === 'GET' && isLoopbackReq(req)
  if (allowRecorded && url.pathname.startsWith('/page/sound/ai/')) {
    const clip = url.pathname.slice('/page/sound/ai/'.length)
    if (overlayClip.test(clip)) {
      return void readFile(join(overlayDir, clip)).then(
        (bytes) => send(res, 200, bytes, TYPES['.mp3']),
        () => send(res, 404, 'no such recorded clip'),
      )
    }
  }
  if (url.pathname === '/favicon.ico') return send(res, 204, '')
  if (url.pathname === '/icons/icon-192.png' || url.pathname === '/icons/icon-512.png') {
    return void done(readFile(join(root, '..', 'services', 'deploy', url.pathname)).then(
      bytes => send(res, 200, bytes, 'image/png'),
      () => send(res, 404, 'missing radio artwork'),
    ))
  }
  const isStudioSpaRoute = /^\/studio(?:\/(?:podium|audio|finish|ui-kit))?\/?$/.test(url.pathname)
  const studioFrame = ['/studio/audio/', '/studio/podium/'].includes(url.pathname) && req.headers['sec-fetch-dest'] === 'iframe'
  if (url.pathname.startsWith('/studio/') &&
      (!isStudioSpaRoute || studioFrame || req.headers['x-vw-studio-page'] === '1')) {
    return void done(studioAsset(res, url))
  }
  if (url.pathname === '/games/sandbox') {
    res.writeHead(302, { ...HEADERS, Location: `/games/sandbox/${url.search}` })
    return res.end()
  }
  const path = url.pathname === '/' || url.pathname === '/city' || isStudioSpaRoute
    ? 'page/index.html'
    : url.pathname === '/games/sandbox/'
      ? 'games/sandbox/index.html'
      : url.pathname
  const rawHotswap = url.searchParams.get('hotswap')
  const hotswapToken = isLoopbackReq(req) && isValidHotswapToken(rawHotswap) ? rawHotswap : null
  done(file(res, path, String(req.headers.host ?? '').replace(/:\d+$/, ''), allowRecorded, url.searchParams.get('realm'), hotswapToken))
})
/** What else ends with this process (server.ts's door): each is started when it is told to stop, and waited for. */
export const endings: (() => unknown)[] = []
let stopping = false
/** Ends this process once every world has put what it holds into its file. A world that does not answer is not waited for. */
export function shutdown() {
  if (stopping) return
  stopping = true
  const tasks: Promise<unknown>[] = endings.map(async (end) => end())
  for (const r of realms.values()) {
    if (!r.world) continue
    const w = r.world
    r.world = null
    tasks.push(w.close().catch(() => {}))
  }
  if (studioBridge) tasks.push(studioBridge.close().catch(() => {}))
  shaderHotswap.close()
  server.close()
  void Promise.race([Promise.allSettled(tasks).then(() => 'stopped: every world is in its file'), new Promise((r) => setTimeout(r, 10_000, 'stopped: a world did not answer in 10 s and was left'))])
    .then((said) => { console.log(said); process.exit(0) })
}
server.listen(port, '127.0.0.1', () => {
  const pageUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  console.log(`engine page on ${pageUrl}/ (reports kept in ${reports})`)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  if (studioOn) {
    void import('./studio/bridge.ts').then(({ createStudioBridge }) =>
      createStudioBridge({
        port: studioPort,
        gameUrl: pageUrl,
        say: (m) => console.log(`[studio] ${m}`),
      }).then((b) => {
        studioBridge = b
        console.log(`Voxelwright Studio Bridge on ${b.url} (MCP: ${b.url}/mcp)`)
        console.log(`Open ${pageUrl}/city — native T3 Studio IDE loads automatically`)
      }),
    ).catch((e: Error) => console.error(`studio bridge failed to start: ${e.message}`))
  }
})
