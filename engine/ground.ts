// The ground a shared world stands on (#526): the generated town, or San Francisco from a pinned release
// (sf/release.md) that `serve.ts --release <where>` names. One pin for the server's whole life: the pointer is read
// once here, and every world's process (world.ts, one a realm) and every page it serves gets those same bytes, so a
// pointer moved on disk or on the host meanwhile changes nothing until the server is started again.
//
// <where> is a folder on disk (a built static realm, `node sf/build.ts`'s dist-sf, or a staged sf folder with its
// current.json) or the address of a current.json (a server run elsewhere): then each object is fetched the first time
// a world's process needs it and kept on disk under --release-cache once page/bay.ts has checked it against the
// manifest. Reading the format and checking it is page/bay.ts's alone (`hold`); this only finds the bytes.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { landmarksBin } from './sf/landmarks.mjs'
import { tunnelsBin } from './sf/tunnels.ts'
import { createHash } from 'node:crypto'
import { placeRulesBin, rulesFile, type ReleaseFile, type ReleaseManifest, type ReleasePointer } from './sf/place-rules.ts'
import { BUILDING_INPUTS, boundFiles, checkBuildings, withHouses, type Buildings } from './page/building-inputs.ts'
import type { Arrival, ServerGround } from './serve/world-host.ts'

type Bytes = Buffer<ArrayBuffer>
/** What a pointer says. Its version and its release are checked as it is read, and its digests where they are used; that it names its manifest is taken from who wrote it (sf/build.ts, sf/release.py). */
interface Pointer extends ReleasePointer {
  version: number
  /** 1: its buildings are rebuilt ones, and its manifest says what they are bound to. */ buildings?: unknown
  /** The files beside its release, as a site lists them. */ offline?: { objects?: ReleaseFile[] }
}
/** An object as an address gave it. 503: nothing came. */
export interface Fetched { status: number; body: Uint8Array<ArrayBuffer> | null }
/** Reads what a release names, by its address: as `fetch`, but from wherever it lies. */
export type ReleaseRead = (url: string | URL, init?: RequestInit) => Promise<Response>
/** What every file beside the release came as, in `BUILDING_INPUTS`' order. */
type Beside<Names> = { -readonly [at in keyof Names]: Promise<Bytes | null> }

/** The ground a server's worlds stand on, read and checked: see `ground`. The server puts in what it makes itself where a release has none. */
export interface Ground extends ServerGround {
  bytes: Bytes; heroes: Bytes; landmarks: Bytes; tunnels: Bytes; rules: Bytes
  /** The release again if its buildings were rebuilt, checked, else null: a world made on it is replayed on no other (serve/world-file.ts `bindRelease`). */
  buildings: string | null
  read: ReleaseRead; passed: (url: string | URL, body: ArrayBuffer) => void
  map: Bytes | null
  /** `rules` as its pages ask for them (`/bay/rules.bin`): they add the release's generated buildings themselves. */
  pageRules: Bytes
  /** An object the release lists, by its path in the manifest, checked (page/bay.ts `listed`), where this process reads an address's release itself: null till then. */
  listed: ((path: string) => Promise<ArrayBuffer | null>) | null
  /** The shops and plazas (`bay/places.json`) of rebuilt buildings, read and checked as a page asks for them, since no world does. Null on any other release: the page server makes its own. */
  places: (() => Promise<Bytes>) | null
  /** An object a page asks for under `/release/`: the pointer, or one of the pinned release's own. Null for anything else. */
  object(rest: string): Promise<Bytes | null>
}

const here = dirname(fileURLToPath(import.meta.url))
/** Where an address's objects are kept once checked: one folder a host. */
export const CACHE = join(homedir(), '.village', 'engine', 'world', 'releases')

/** The file an address's object is kept in. */
const keptAt = (cache: string, url: string | URL) => { const u = new URL(url), path = normalize(join(cache, u.host.replace(/[^a-z0-9.-]/gi, '_'), decodeURIComponent(u.pathname))); return path.startsWith(cache + sep) ? path : null }
/** Written beside and moved into place, so a reader never meets half a file (two worlds' processes may keep the same one). */
const keep = (path: string, bytes: Uint8Array) => { mkdirSync(dirname(path), { recursive: true }); const part = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.part`; writeFileSync(part, bytes); renameSync(part, path) }

/**
 * What `--release` names, read once: the pointer's bytes and address, the release's digest, the landmarks and the road's
 * marks the server's pages and worlds are given, and where one arrives. Throws, in plain words, where it is not a release.
 * On rebuilt buildings (page/building-inputs.ts) it throws as well where `core`, asked then for the digest of the core
 * this server runs, says another than the release names, and where a file its cells are made of is missing or another one.
 */
export async function ground(where: string, { cache = CACHE, arrive = null, core = null }: { cache?: string; arrive?: Arrival | null; core?: (() => string | Promise<string>) | null } = {}): Promise<Ground> {
  cache = resolve(cache)
  const remote = /^https?:\/\//.test(where)
  let pointer: string, bytes: Bytes, bay: string
  if (remote) {
    pointer = new URL(where).href
    const answer = await fetch(pointer, { cache: 'no-cache', signal: AbortSignal.timeout(FETCH_MOST) }).catch((e) => { throw new Error(`no release at ${pointer}: ${e.name === 'TimeoutError' ? `nothing came in ${FETCH_MOST / 1000} s` : e.message}`) })
    if (!answer.ok) throw new Error(`no release at ${pointer}: ${answer.status}`)
    bytes = Buffer.from(await answer.arrayBuffer())
    bay = new URL('../bay/', pointer).href
  } else {
    const dir = resolve(where), file = [join(dir, 'sf', 'current.json'), join(dir, 'current.json')].find((f) => existsSync(f))
    if (!file) throw new Error(`no release in ${dir}: neither sf/current.json nor current.json is there`)
    pointer = pathToFileURL(file).href
    bytes = readFileSync(file)
    bay = new URL('../bay/', pointer).href
  }
  let said: Pointer
  try { said = JSON.parse(bytes.toString('utf8')) } catch { throw new Error(`${pointer} is not a release pointer`) }
  if (said?.version !== 1 || !/^[0-9a-f]{64}$/.test(said.release ?? '')) throw new Error(`${pointer} is not a release pointer this server reads`)
  const release = said.release
  const fetchOnce = once()
  const { read, passed } = reading({ pointer, bytes, cache, remote, fetcher: fetchOnce })
  // What a site's pointer says of the files beside its release. They change with the site's code while the release stays
  // (a new landmark is one), so a server started again on its kept copies stood on yesterday's bridge.
  const listed = new Map((Array.isArray(said.offline?.objects) ? said.offline.objects : []).filter((o) => /^[0-9a-f]{64}$/.test(o?.sha256 ?? '')).map((o) => [o.path, o.sha256]))
  /**
   * What lies beside the release for every core (landmarks, the road's marks): a kept copy where the pointer says it is
   * still that one. Null where it is not there, which only one the pointer does not list may be: a world without
   * something its pages have would be another world, so the start fails and the next one asks again. One that rebuilt
   * buildings are `bound` to is there and is the one their release names, on this disk as well.
   */
  const beside = async (name: string, sha256: string | null | undefined = listed.get(`bay/${name}`), bound = false, dir = bay): Promise<Bytes | null> => {
    const url = new URL(name, dir).href
    if (!remote) {
      let body: Bytes | null = null
      try { body = readFileSync(fileURLToPath(url)) } catch { /* not there */ }
      if (bound && !body) throw new Error(`${name} is missing beside release ${release}, whose buildings are bound to it`)
      // (It is there, or the line above threw.)
      if (bound && createHash('sha256').update(body!).digest('hex') !== sha256) throw new Error(`${name} is not the one release ${release} names`)
      return body
    }
    const path = keptAt(cache, url)
    const matches = (body: Bytes) => !sha256 || createHash('sha256').update(body).digest('hex') === sha256
    if (path && existsSync(path)) {
      const kept = readFileSync(path)
      if (matches(kept)) return kept
    }
    // Within the same time as anything of a release: a host that says nothing does not hold the server's start for ever.
    let why = ''
    const body = await fetch(url, { signal: AbortSignal.timeout(FETCH_MOST) })
      .then(async (r) => { if (r.ok) return Buffer.from(await r.arrayBuffer()); why = String(r.status); return null })
      .catch((e) => { why = e.name === 'TimeoutError' ? `nothing came in ${FETCH_MOST / 1000} s` : e.message; return null })
    if (!body) {
      if (bound) throw new Error(`${url} did not come (${why}), and the buildings of release ${release} are bound to it`)
      if (listed.has(`bay/${name}`)) throw new Error(`${url} did not come (${why}), and ${pointer} lists it`)
      if (why !== '404') console.error(`${url}: ${why}`)
      return null
    }
    // Not the one the pointer lists: the site is changing under us. Started again in a moment, both are of one build.
    if (bound && !matches(body)) throw new Error(`${url} is not the one release ${release} names`)
    if (!matches(body)) throw new Error(`${url} is not the one ${pointer} lists: the release there is being replaced`)
    if (path) keep(path, body)
    return body
  }
  // Rebuilt buildings: everything of theirs is refused here, before a file of theirs is kept or a world is opened.
  const bound = said.buildings === undefined ? null : await rebuilt({ said, release, pointer, read })
  if (bound && core) {
    const runs = await core()
    if (runs !== bound.serverCoreSha256) throw new Error(`this server runs core ${String(runs).slice(0, 12)}, and the buildings of release ${release} were built with core ${bound.serverCoreSha256.slice(0, 12)}. Run the server the city was built with, or build the city again. See "Rebuilt buildings" in guide/hosting.md`)
  }
  // Theirs are kept under the release itself too: `/bay/` may be the next city's by now, and a page may ask for one late.
  const shelf = `releases/${release}/bay/`, named: Record<string, string> = bound ? boundFiles(bound) : {}
  // (`beside` throws where one they are bound to is missing, so it never says null of one.)
  const own = (name: string) => beside(name, named[name], true, new URL(shelf, pointer).href).catch(() => beside(name, named[name], true)) as Promise<Bytes>
  const input = (name: string) => (bound ? own(name) : beside(name))
  // The landmarks and the squares the marks cover are what every core holds before it makes anything (bay.ts `prepare`).
  // A staged release has none beside it: the engine's own landmarks then, and marks the server makes from the city's graphs.
  // The manifest too, from an address: a host that does not give it fails the start here, plainly and in bounded time,
  // not a world's process later. It is then on its way to that process already (`once` holds it a minute).
  const manifest = remote ? new URL(said.manifest ?? '', pointer).href : null
  const [heroesKept, squares, marks, kerbs, bridges, landmarksKept, tunnelsKept, rulesKept, mapBin, manifested] = await Promise.all([
    ...BUILDING_INPUTS.map(input) as Beside<typeof BUILDING_INPUTS>, bound ? own(rulesFile(said)) : beside(rulesFile(said), said.rulesSha256), beside('map.bin'),
    manifest && (existsSync(keptAt(cache, manifest) ?? '') ? { status: 200 } : fetchOnce(manifest)),
  ])
  if (manifested && manifested.status !== 200) throw new Error(`no release at ${pointer}: its manifest did not come (${manifested.status === 503 ? `nothing came in ${FETCH_MOST / 1000} s, or the host could not be reached` : manifested.status})`)
  const heroes = heroesKept ?? readFileSync(join(here, 'sf', 'heroes.json'))
  const landmarks = landmarksKept ?? Buffer.from(landmarksBin())
  const tunnels = tunnelsKept ?? Buffer.from(tunnelsBin())
  const object = async (path: string) => { const answer = await read(new URL(path, new URL(said.manifest ?? '', pointer))); return answer.ok ? Buffer.from(await answer.arrayBuffer()) : null }
  const inventory = await object(''), index: ReleaseManifest | null = inventory && JSON.parse(inventory.toString('utf8'))
  // A staged release may have no built rules. Use the same fine-tile
  // digests as the static build, reading only under this pinned release.
  const pageRules = rulesKept ?? Buffer.from(placeRulesBin(index?.levels?.[0]?.tiles))
  if (said.rulesSha256 && createHash('sha256').update(pageRules).digest('hex') !== said.rulesSha256) {
    throw Error(`place rules do not match release ${release}`)
  }
  // Its generated buildings (#2844) go behind them, as its pages put them, or a world would be walked in another city. (A
  // trial's rules hold others already.)
  let rules = pageRules
  if (index?.houses && !said.trial) {
    const { path, bytes: size, sha256 } = index.houses, url = new URL(path, new URL(said.manifest, pointer)).href, is = (body: Bytes | null): body is Bytes => body?.length === size && createHash('sha256').update(body).digest('hex') === sha256
    const kept = remote && !existsSync(keptAt(cache, url) ?? '') ? null : await object(path), pack = is(kept) || !remote ? kept : await steadily(url)
    if (!is(pack)) throw Error(`the generated buildings of release ${release} did not come: ${path}`)
    // (Its path is a plain name under its release, so there is a place for it in the cache.)
    if (remote && pack !== kept) keep(keptAt(cache, url)!, pack)
    rules = Buffer.from(withHouses(pageRules, pack).buffer)
  }
  // A pointer that says nothing of buildings is of an ordinary release, or does not agree with its manifest.
  if (!bound) await rebuilt({ said, release, pointer, read })
  const realm: { arrive: Arrival } = JSON.parse(readFileSync(join(here, 'sf', 'realm.json'), 'utf8'))
  const held: Record<string, Bytes | null> = { 'heroes.json': heroes, 'marks-squares.bin': squares, 'marks.bin': marks, 'kerbs.bin': kerbs, 'bridges.bin': bridges, 'landmarks.bin': landmarks, 'tunnels.bin': tunnels, [rulesFile(said)]: pageRules }
  return {
    buildings: bound && release,
    release, pointer, bytes, read, passed, heroes, squares, marks, kerbs, bridges, landmarks, tunnels, rules, map: mapBin, remote, cache, fetchOnce,
    pageRules,
    listed: null,
    places: bound && (() => own('places.json')),
    /** Where one arrives: `--arrive x,y,z,yaw`, else the SF realm's own record (sf/realm.json). */
    arrive: arrive ?? realm.arrive,
    async object(this: Ground, rest: string) {
      if (rest === 'current.json') return bytes
      // Plain names under the pinned release only: no step up, no escapes, no backslash (`read` is bounded as well).
      if (!rest.startsWith(`releases/${release}/`) || !/^[A-Za-z0-9._/-]+$/.test(rest) || rest.split('/').some((part) => part === '..' || part === '.' || part === '')) return null
      // What rebuilt buildings are bound to, by its name alone: the bytes this server checked and holds, or reads now.
      if (bound && rest.startsWith(shelf)) {
        const name = rest.slice(shelf.length)
        // (Buildings that are bound have it.)
        if (name === 'places.json') return this.places!().catch((e) => { console.error(e.message); return null })
        return Object.hasOwn(named, name) ? held[name] : null
      }
      // From an address: the manifest (kept on disk once checked), or only what it lists, through bay.ts (`listed`, set by
      // serve.ts), checked as tiles are and so kept on disk once. Nothing else is asked of the host.
      if (remote) {
        if (rest === said.manifest) { const answer = await read(new URL(rest, pointer)).catch(() => null); return answer?.ok ? Buffer.from(await answer.arrayBuffer()) : null }
        const dir = said.manifest.replace(/[^/]*$/, '')
        if (!this.listed || !rest.startsWith(dir)) return null
        const body = await this.listed(rest.slice(dir.length)).catch(() => null)
        return body ? Buffer.from(body) : null
      }
      const answer = await read(new URL(rest, pointer)).catch(() => null)
      return answer?.ok ? Buffer.from(await answer.arrayBuffer()) : null
    },
  }
}

/**
 * What a release with rebuilt buildings is bound to (page/building-inputs.ts), from its manifest, whose digest is the
 * release: the survey, the rules, the skyline, both cores and every file beside it. Null for a release that says nothing
 * of them, whose manifest is read by whoever needs it, as before. Throws where one says it and the rest does not agree.
 */
async function rebuilt({ said, release, pointer, read }: { said: Pointer; release: string; pointer: string; read: ReleaseRead }) {
  const answer = await read(new URL(said.manifest ?? '', pointer)), body = answer.ok ? Buffer.from(await answer.arrayBuffer()) : Buffer.alloc(0)
  if (said.buildings !== undefined && !answer.ok) throw new Error(`no release at ${pointer}: its manifest did not come (${answer.status})`)
  if (said.buildings === undefined && !body.includes('"buildings"')) return null
  if (createHash('sha256').update(body).digest('hex') !== release) throw new Error(`the manifest is not release ${release}`)
  const { buildings }: { buildings?: Partial<Buildings> } = JSON.parse(body.toString('utf8'))
  if (said.buildings === undefined && buildings === undefined) return null
  try { return checkBuildings(buildings, said) } catch (e) { throw new Error(`release ${release}: ${(e as Error).message}`) }
}

/** Lets go of an address's other releases kept in `cache`: for a server that has the folder to itself (server.mjs) and follows a site from one to the next. */
export function onlyRelease(cache: string, release: string) {
  let gone = 0
  for (const host of readdirSync(cache, { withFileTypes: true })) {
    const at = join(cache, host.name, 'releases')
    if (!host.isDirectory() || !existsSync(join(at, release))) continue
    for (const old of readdirSync(at)) if (/^[0-9a-f]{64}$/.test(old) && old !== release) { rmSync(join(at, old), { recursive: true, force: true }); gone++ }
  }
  return gone
}

/** What `reading` is given: what `ground` read of the release, and how an address's object is asked for. */
export interface Reading { pointer: string; bytes: Uint8Array<ArrayBuffer>; cache?: string; remote: boolean; fetcher?: (url: string) => Promise<Fetched> }

/**
 * How a world's process reads what the pinned release names (page/bay.ts `hold`), from what `ground` read: `read` an
 * object as a Response (the pinned pointer itself, a file, or an address's kept copy, else fetched and not yet kept),
 * and `passed` an object that came and passed bay.ts's checks, which for an address is kept on disk from then on.
 */
export function reading({ pointer, bytes, cache = CACHE, remote, fetcher = once() }: Reading) {
  cache = resolve(cache)
  // Nothing is read but the pointer and what lies under its pinned release's folder, however a name was spelled.
  const root = new URL(`releases/${JSON.parse(Buffer.from(bytes).toString('utf8')).release}/`, pointer).href
  const read: ReleaseRead = async (url, init) => {
    const u = new URL(url)
    if (u.href === pointer) return new Response(bytes)
    if (!u.href.startsWith(root) || u.search || u.hash) return new Response('not of the pinned release', { status: 404 })
    if (u.protocol === 'file:') { try { return new Response(readFileSync(fileURLToPath(u))) } catch { return new Response('not there', { status: 404 }) } }
    const path = keptAt(cache, u)
    if (path && existsSync(path)) return new Response(readFileSync(path))
    const got = await fetcher(u.href)
    return new Response(got.body, { status: got.status })
  }
  const passed: Ground['passed'] = (url, body) => { if (!remote) return; const path = keptAt(cache, url); if (path && !existsSync(path)) keep(path, Buffer.from(body)) }
  return { read, passed }
}

/**
 * An address's object fetched once however many ask for it at the same time, and its answer held a minute (till
 * whoever checks it has kept it on disk): {status, body}. The server's own thread holds the one of these its worlds'
 * processes ask through (world.ts), so the host is asked for an object once.
 */
export function once() {
  const coming = new Map<string, Promise<Fetched>>()
  /** Bytes held for whoever checks them: no more than HELD_MOST, past which what comes is not held after it is handed on. */
  let holding = 0
  return (url: string): Promise<Fetched> => {
    let got = coming.get(url)
    if (!got) {
      // Never longer than this: everyone in the world waits behind a tile on its way. A body cut short is a failure too.
      got = fetch(url, { signal: AbortSignal.timeout(FETCH_MOST) }).then(async (r) => ({ status: r.status, body: r.ok ? new Uint8Array(await r.arrayBuffer()) : null })).catch(() => ({ status: 503, body: null }))
      coming.set(url, got)
      // What came is held a minute for whoever checks and keeps it; what did not is asked for again next time.
      void got.then((g) => {
        if (!g.body || holding + g.body.byteLength > HELD_MOST) return void coming.delete(url)
        holding += g.body.byteLength
        setTimeout(() => { coming.delete(url); holding -= g.body!.byteLength }, 60_000).unref()
      })
    }
    return got
  }
}
/** How long an object of an address's release is waited for, ms. */
const FETCH_MOST = 15_000
/** A big object's bytes, or null: waited for as long as another piece of it comes within that time, on however slow a link. */
async function steadily(url: string) {
  const ac = new AbortController(), parts: Uint8Array<ArrayBuffer>[] = []
  let timer: NodeJS.Timeout | undefined
  const came = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(), FETCH_MOST) }
  came()
  try {
    const answer = await fetch(url, { signal: ac.signal })
    if (!answer.ok) return null
    // (An answer to a GET that went well has a body, if an empty one.)
    for await (const part of answer.body!) { came(); parts.push(part) }
    return Buffer.concat(parts)
  } catch { return null } finally { clearTimeout(timer) }
}
/** The most bytes of an address's objects held in memory at once, waiting to be checked and kept. */
const HELD_MOST = 64 << 20

/** `--arrive x,y,z,yaw` (cells, radians) as a realm's arrival, or null; throws where it is not four numbers. */
export function arrival(said: string | undefined): Arrival | null {
  if (!said) return null
  const n = said.split(',').map(Number)
  if (n.length !== 4 || !n.every(Number.isFinite)) throw new Error('--arrive is x,y,z,yaw: cells and radians')
  return { at: n.slice(0, 3), yaw: n[3], pitch: 0 }
}
