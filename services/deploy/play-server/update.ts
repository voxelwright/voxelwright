// Keeps the shared server on the version voxels.world is on (#2386). voxelwright-update.timer runs it every minute on
// the VPS: it asks the site which build is live, gets that build's server from where the deploy put it, points `live` at
// it, and leaves a word for the running one that a newer is in place. Nobody holds a key to this machine for it: it only
// ever reads public addresses, and it runs as a user of its own who may write one folder and start or stop nothing.
//
//   update.ts            one look (what the timer runs)
//   update.ts --status   what is live, what is in place and what is running; changes nothing
//   update.ts --phrase   the server's phrase, once the version in place runs and the master lists it (install.sh)
//
// How hard the running server is asked to go depends on who can still join it (`plan`):
//   soon         pages of the live site cannot join it (another city release, another wire). It tells its players and
//                starts again within five minutes, at once when nobody plays.
//   when empty   anything else: it starts again once nobody plays.
// run.ts, which holds the server's process, reads that word and passes it on.
//
// A version has to come up well (`UP`) soon after it first starts (`TRIAL`), or the last one that did is put back, and
// it is left alone for an hour, then two, then four. Where none has yet (just installed), the one in place has that time
// before another takes its place. All of it is counted in looks and not by the clock, which jumps; and a look at which
// the site or the master does not answer says nothing about a version, which needs both to start.
//
// A city release with rebuilt buildings names the one server core that may stand on it (`cityOf`, #2580). A version with
// another core is not put in place for it, nor put back, and the running server is not sent out for one: it stays up on
// its city until the server that fits is here, or the site goes back. Nor is anything done for such a city where the unit
// does not start its servers with --separate-building-worlds (run.ts says so): each would refuse the world it is given.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const PLATFORM = 'linux-x64'
/** How many looks in a row one start of a version has to answer, and be listed with its password, to be a good one. */
export const UP = 3
/** How many looks a version gets for that. */
export const TRIAL = 6
/** How many looks one that failed is left alone, the first time. */
export const REST = 60
/** How many looks a deploy has to put its server out before the old one is started again on the site's new city anyway. */
export const ARCHIVE_WAIT = 20
/** The server's flag for a world of its own in each rebuilt city (engine/server.ts). */
export const APART = '--separate-building-worlds'
/** The most an archive may be: about four of today's. */
const ARCHIVE_MOST = 256 << 20

export const COMMIT = /^[0-9a-f]{12}$/
const DIGEST = /^[0-9a-f]{64}$/
/** The site's build.json as it came. Its commit and release are looked at here before anything uses them. */
export interface SiteSaid { commit?: string; release?: string; proto?: number | null }
/** What the site is on. */
export interface Site { commit: string; release: string; /** Null: a site from before it said. */ proto: number | null }
/** The site's build.json: which commit is live, on which city release, and which protocol its pages speak (null: a site from before it said). */
export function readSite(json: SiteSaid | null): Site {
  if (!COMMIT.test(json?.commit ?? '') || !DIGEST.test(json?.release ?? '')) throw new Error('its build.json names no build this reads')
  // (Neither is missing here: an empty text is no commit and no digest.)
  return { commit: json!.commit!, release: json!.release!, proto: Number.isInteger(json!.proto) ? json!.proto! : null }
}
/** The small file a deploy puts beside its server's archive: `offerOf` writes it. One that came over the net is taken for this, and `readOffer` refuses what is not. */
export interface OfferSaid extends Offer { version: number }
/** A server that can be had: its archive's name, size in bytes and SHA-256, and what is in it. */
export interface Offer {
  commit: string; proto: number; file: string; size: number; sha256: string
  /** The digest of its core. A server from before rebuilt buildings says nothing of it. */ serverCoreSha256?: string
}
/** What a deploy says of its server (scripts/packages.ts). The archive's name follows from the commit, so nothing it says becomes a path. */
export function readOffer(json: OfferSaid | null, commit: string): Offer {
  if (json?.version !== 1 || !COMMIT.test(json.commit ?? '') || !DIGEST.test(json.sha256 ?? '') || !Number.isInteger(json.proto) || !Number.isInteger(json.size) || json.size <= 0 || json.size > ARCHIVE_MOST) throw new Error('what is published names no server this reads')
  if (json.commit !== commit || json.file !== `${nameOf(commit)}.tar.gz`) throw new Error(`what is published names another server: ${String(json.file).slice(0, 80)}`)
  // (Servers from before rebuilt buildings say nothing of their core.)
  if (json.serverCoreSha256 !== undefined && !DIGEST.test(json.serverCoreSha256)) throw new Error('what is published names a core this does not read')
  return { commit, proto: json.proto, size: json.size, sha256: json.sha256, file: json.file, ...(json.serverCoreSha256 && { serverCoreSha256: json.serverCoreSha256 }) }
}
/** That, as scripts/packages.ts writes it: of an archive ({file, size, sha256}) and the bytes of the core in it. */
export const offerOf = (commit: string, proto: number, { file, size, sha256 }: Pick<Offer, 'file' | 'size' | 'sha256'>, core: Uint8Array): OfferSaid => ({ version: 1, commit, proto, file, size, sha256, serverCoreSha256: digestOf(core) })
const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const nameOf = (commit: string) => `voxelwright-server-${commit}-${PLATFORM}`

/** What `plan` goes by: its comment says what each is. */
export interface Standing {
  site: Site; installed: { commit: string }; running: { commit: string; proto: number | null; release: string } | null
  behind?: number; bad?: string | null; held?: string | null
}
/** What the running server should do, or be told to, and why. */
export interface Plan { do: 'nothing' | 'wait' | 'soon' | 'when empty'; why: string }
/**
 * What to do, from what is live (`site`: {commit, release, proto}), in place (`installed`: {commit}), and up (`running`:
 * {commit, proto, release}, or null). `behind` is how many looks the site has been on a build whose server is not in
 * place while its pages cannot join; `bad` is a commit that was taken back; `held` is why the one in place cannot
 * stand on the site's city at all, or null.
 */
export function plan({ site, installed, running, behind = 0, bad = null, held = null }: Standing): Plan {
  if (!running) return { do: 'nothing', why: 'the server does not answer: its own unit starts it' }
  if (held) return { do: 'wait', why: held }
  const another = running.commit !== installed.commit
  if (another && running.commit === bad) return { do: 'soon', why: `${installed.commit} was put back` }
  const shut = running.release !== site.release ? 'the site is on another city release' : site.proto !== null && running.proto !== null && running.proto !== site.proto ? 'the site speaks another protocol' : null
  if (shut && installed.commit !== site.commit && behind < ARCHIVE_WAIT) return { do: 'wait', why: `${shut}, and the server of ${site.commit} is not published yet` }
  // (Only where a start would change something: another version, or this one on the site's city.)
  if (shut) return another || running.release !== site.release ? { do: 'soon', why: shut } : { do: 'wait', why: `${shut}, and there is no server of ${site.commit}` }
  if (another) return { do: 'when empty', why: `${installed.commit} is in place` }
  return { do: 'nothing', why: installed.commit === site.commit ? 'up to date' : `pages of ${site.commit} can join it, and its own server is not in place` }
}

// ── The machine ──────────────────────────────────────────────────────────
const ROOT = '/opt/voxelwright-play'
/** The machine's folders and addresses, all in one place, so a check can stand its own in for them. */
export const HERE = {
  site: 'https://voxels.world', offers: 'https://github.com/voxelwright/voxelwright/releases/download/servers',
  /** <commit>/ for each version here, `live` (a link to the one to start next) and `ask` (a word for the one that runs). The updater's own. */
  servers: `${ROOT}/servers`, live: `${ROOT}/servers/live`, ask: `${ROOT}/servers/ask`,
  /** Which version runs, which start of it, and whether it was given APART: "<commit> <id>[ apart]" (run.ts). */
  running: '/run/voxelwright-play/version', state: '/var/lib/voxelwright-update/state.json',
  world: 'http://127.0.0.1:5747', master: 'http://127.0.0.1:8791',
}
/** Those folders and addresses, on this machine or a check's. */
export type Here = typeof HERE
/** A file as JSON, or null. Whoever asks says what it is taken for. */
const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
/** What an address says, or null where it does not or that is more than `most` bytes. (An answer with no body at all ends in the `catch`, as a broken one does.) */
const askBytes = async (url: string, timeout: number, most: number) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout) }), parts: Uint8Array<ArrayBuffer>[] = []
    if (!r.ok) { await r.body?.cancel(); return null }
    let size = 0
    for await (const b of r.body!) { size += b.length; if (size > most) return null; parts.push(b) }
    return Buffer.concat(parts)
  } catch { return null }
}
/** What an address says, or null where that is not JSON of a sane size: a broken server may say anything. Whoever asks looks at what it is. (Where nothing came, it is the `catch` that answers.) */
const askJson = async (url: string, timeout = 5000) => { try { return JSON.parse((await askBytes(url, timeout, 1 << 20))!.toString('utf8')) } catch { return null } }
/** The most a city's manifest may be: about twenty of today's. */
const MANIFEST_MOST = 16 << 20
/** The city the site is on. */
interface City { commit: string; release: string; core: string | null }
/**
 * The city the site is on, for a server: {commit, release, core}, where `core` is the digest of the only server core that
 * may stand on it, or null for an ordinary city, which any may. It is read from the release's manifest, whose own digest
 * the release is. Throws where the site does not say it plainly: then no server could start on that city either.
 */
async function cityOf(at: Here, { commit, release }: Site): Promise<City> {
  const pointer: { release?: unknown; buildings?: unknown; manifest?: unknown } | null = await askJson(`${at.site}/current.json`)
  if (pointer?.release !== release) throw new Error('its current.json does not name the city its build names')
  if (pointer.buildings === undefined) return { commit, release, core: null }
  if (pointer.buildings !== 1 || pointer.manifest !== `releases/${release}/manifest.json`) throw new Error('its current.json names rebuilt buildings in a way this does not read')
  const body = await askBytes(`${at.site}/${pointer.manifest}`, 20_000, MANIFEST_MOST)
  if (!body) throw new Error('the manifest of its city did not come')
  if (digestOf(body) !== release) throw new Error('the manifest of its city is not the one its release names')
  const { buildings }: { buildings?: { version?: unknown; serverCoreSha256: string } | null } = JSON.parse(body.toString('utf8'))
  if (buildings?.version !== 1 || !DIGEST.test(buildings.serverCoreSha256 ?? '')) throw new Error('its rebuilt city names no server core')
  return { commit, release, core: buildings.serverCoreSha256 }
}
/** The city release the server stands on, or null: then it does not answer, whatever it said. */
export const ground = async (at: Pick<Here, 'world'>, timeout?: number): Promise<string | null> => { const said: { release?: unknown } | null = await askJson(`${at.world}/world/ground`, timeout); return typeof said?.release === 'string' && DIGEST.test(said.release) ? said.release : null }
/** Written beside and moved into place: nobody reads half of it. */
export const put = (path: string, text: string) => { writeFileSync(`${path}.new`, text); renameSync(`${path}.new`, path) }

/** The digest of the core that lies in a version's folder, for one from before its deploy said it; null where there is none to be read. */
const coreIn = (dir: string) => { try { const f = join(dir, 'engine/page/core.wasm'), is = statSync(f); return is.isFile() && is.size && is.size <= ARCHIVE_MOST ? digestOf(readFileSync(f)) : null } catch { return null } }

/** A version in the updater's folder. `core` reads the digest of its core, null where there is none. */
interface Version { commit: string; proto: number | null; sha256: string | null; core: () => string | null }
/** What run.ts wrote down as a start began. */
interface Started { commit: string; id: string; apart: boolean }
/** The version that answers: which start of it, on which city. */
interface Running extends Version { id: string; release: string }
/** A server on the master's list. The master is this machine's own, and what it says is still looked at. */
interface Listed { locked?: unknown; pin?: unknown; phrase?: string | null }
/** What is in place, what runs, and whether the master lists what runs as the one server it has, behind its password. */
async function machine(at: Here) {
  const about = (commit: string): Version | null => {
    if (!COMMIT.test(commit) || !existsSync(join(at.servers, commit))) return null
    const is: Partial<Offer> | null = readJson(join(at.servers, commit, 'server.json'))
    return { commit, proto: is?.proto ?? null, sha256: is?.sha256 ?? null, core: () => is?.serverCoreSha256 ?? coreIn(join(at.servers, commit)) }
  }
  const starts = (): Started | null => { try { const [commit, id, apart] = readFileSync(at.running, 'utf8').trim().split(' '); return { commit, id, apart: apart === 'apart' } } catch { return null } }
  const [release, list]: [string | null, { lobbies?: unknown } | null] = await Promise.all([ground(at), askJson(`${at.master}/lobbies`)])
  const started = starts(), running: Running | null = release && started && about(started.commit) ? { ...about(started.commit)!, id: started.id, release } : null
  const lobbies: (Listed | null)[] | null = Array.isArray(list?.lobbies) ? list.lobbies : null
  const lobby = running && lobbies?.length === 1 && lobbies[0]?.locked === true && lobbies[0].pin === release ? lobbies[0] : null
  let installed: Version | null = null
  try { installed = about(readlinkSync(at.live)) } catch { /* none yet */ }
  return { about, starts, started, running, lobby, installed, masterAnswers: !!lobbies }
}

/** What one look leaves for the next (its own file). */
interface Looked {
  site?: Site; /** The site's own mark for that build.json. */ etag?: string | null; city?: City
  /** The start that is up and listed, and at how many looks in a row. */ up?: { id: string; looks: number }
  /** How many looks the version in place has had without having come up well. */ trial?: number
  /** The last version that did. */ good?: string
  /** One that was taken back, how often, and how many looks it is still left alone. */ bad?: { commit: string; tries: number; rest: number }
  /** The start that was told to go soon and for what, how many before it were, and for how many looks no other is. */ sent?: { what: string; id: string; tries: number; rest: number }
  /** `plan`'s. */ behind?: number
  said?: string[]
}

/** One look at everything, and what follows from it. Gives what the running server was told. */
export async function look(at: Here = HERE, log: (line: string) => void = console.log): Promise<Plan['do']> {
  const state: Looked = readJson(at.state) ?? {}, keep = () => put(at.state, `${JSON.stringify(state)}\n`)
  // Said once, and again only after a look at which it was not so.
  const said: string[] = [], tell = (line: string) => { if (!state.said?.includes(line)) log(line); said.push(line) }
  const place = (commit: string) => { rmSync(`${at.live}.new`, { force: true }); symlinkSync(commit, `${at.live}.new`); renameSync(`${at.live}.new`, at.live) }

  // (Stopped while one archive took another's place, in `fetched`.)
  for (const f of readdirSync(at.servers)) if (/^[0-9a-f]{12}\.old$/.test(f) && !existsSync(join(at.servers, f.slice(0, 12)))) renameSync(join(at.servers, f), join(at.servers, f.slice(0, 12)))

  const here = await machine(at), { started, running, lobby } = here
  let { installed } = here
  if (!installed) throw new Error(`${at.live} names no server of ${at.servers}: run install.sh`)
  let siteAnswers = false
  try {
    const got = await fetch(`${at.site}/build.json`, { headers: state.etag && state.site ? { 'If-None-Match': state.etag } : {}, signal: AbortSignal.timeout(20_000) })
    if (!got.ok && got.status !== 304) throw new Error(`it answered ${got.status}`)
    if (got.status !== 304) { state.site = readSite(await got.json() as SiteSaid | null); state.etag = got.headers.get('etag') }
    siteAnswers = true
  } catch (e) { tell(`cannot read the site: ${(e as Error).message}`) }
  // What its city asks of a server, read once: of a rebuilt one the release's digest covers it, of an ordinary one only the pointer says so, which is read again with each build.
  // (Whatever is known, or was answered just now, there is a `site`; and what is known is `state.city`.)
  const { site } = state, known = () => !!site && state.city?.release === site.release && (state.city.core !== null || state.city.commit === site.commit)
  if (siteAnswers && !known()) try { state.city = await cityOf(at, site!) } catch (e) { siteAnswers = false; tell(`cannot read the site: ${(e as Error).message}`) }
  // On a rebuilt one a server also has to be told to keep its world apart, and whether it is, the last start says.
  const ready = !known() || state.city!.core === null || !!started?.apart
  if (!ready) tell(`the site's city has rebuilt buildings and the unit's last start did not have ${APART}: nothing is put in place or sent out for it`)
  /** Whether a version may stand on the site's city. Of none where that is not known. */
  const fits = (version: { core: () => string | null | undefined } | null | undefined) => known() && ready && (state.city!.core === null || version?.core() === state.city!.core)

  // ── How the version in place is doing. One that waits for players to leave the last is not judged yet. ──
  // (Only what runs is listed: where there is a `lobby`, `running` is there too.)
  if (lobby && running!.commit === installed.commit) {
    state.up = { id: running!.id, looks: state.up?.id === running!.id ? state.up.looks + 1 : 1 }
    if (state.up.looks >= UP) { state.good = installed.commit; if (state.bad?.commit === installed.commit) delete state.bad }
  } else if (here.masterAnswers) delete state.up
  if (state.good === installed.commit) delete state.trial
  else if ((!started || started.commit === installed.commit) && siteAnswers && here.masterAnswers) state.trial = (state.trial ?? 0) + 1
  // (No count at all is not enough of them either: `undefined` is never the greater. So with `rest` below.)
  const failed = state.trial! >= TRIAL, back = failed && state.good ? here.about(state.good) : null
  // (One that cannot stand on this city would only fail as well.)
  if (back && !fits(back)) { if (known() && ready) tell(`${installed.commit} did not come up well, and ${state.good} has another core than the site's city needs: waiting for a server that has it`) }
  else if (back) {
    const tries = state.bad?.commit === installed.commit ? state.bad.tries + 1 : 1
    tell(`${installed.commit} did not come up well: ${state.good} is put back`)
    state.bad = { commit: installed.commit, tries, rest: Math.min(REST * 2 ** (tries - 1), 24 * REST) }
    delete state.trial
    keep()
    // (`back` is that one, and here.)
    place(state.good!)
    installed = here.about(state.good!)!
  }

  // ── The site's version, where it is not in place: one still here, or the one its deploy put out a few minutes after it. ──
  // With none to go back to yet, the one in place has its time first: it may be the one to go back to. One that cannot stand on this city has no time to give, and is no reason to let another rest.
  const first = !state.good && (state.trial ?? 0) < TRIAL && fits(installed), resting = state.bad?.rest! > 0 && state.bad!.commit === site?.commit && fits(installed)
  if (state.bad?.rest! > 0) state.bad!.rest--
  // The site's version is here and is no use: it has another core, or did not come up. Then only another archive of it helps.
  const had = site && here.about(site.commit), spent = !!had && (!fits(had) || (failed && !running && installed.commit === site.commit))
  if (known() && ready && (installed.commit !== site!.commit || spent) && !first && !resting) {
    try {
      const found = had && !spent ? null : await fetch(`${at.offers}/${nameOf(site!.commit)}.json`, { signal: AbortSignal.timeout(20_000) }).then(async (r) => {
        if (r.ok) return readOffer(await r.json() as OfferSaid | null, site!.commit)
        if (r.status !== 404) throw new Error(`the servers' page answered ${r.status}`)
        return null
      })
      const offer = found && found.sha256 !== had?.sha256 ? found : null
      if (offer && !fits({ core: () => offer.serverCoreSha256 })) throw new Error(`the server published for ${site!.commit} has another core than the site's city needs`)
      if (offer) await fetched(offer, at)
      if (offer || (had && !spent)) {
        delete state.trial
        delete state.up
        keep()
        // (It is here: it was before, or has just been unpacked.)
        place(site!.commit)
        installed = here.about(site!.commit)!
        tell(`${site!.commit} is in place`)
      }
    } catch (e) { tell(`no update: ${(e as Error).message}`) }
  }

  // ── What the one that runs should do about it ──
  let next: Plan = { do: 'nothing', why: 'the site has not said yet what is live' }
  // A server reads its city from the site as it starts, and is found through the master: while either does not answer, one
  // that runs is left to run.
  if (site && (!siteAnswers || !here.masterAnswers)) next = { do: 'wait', why: `a server cannot come up without the ${siteAnswers ? 'master' : 'site'}` }
  else if (site) {
    const held = !ready ? `the server is not started with ${APART}, which the site's rebuilt city needs` : fits(installed) ? null : `${installed.commit} has another core than the site's rebuilt city needs, and no server that has it is in place`
    const judged = (behind: number | undefined) => plan({ site, installed, running, behind, bad: state.bad?.commit, held })
    // (Between two starts there is nothing to judge, and what was known of the last one holds.)
    if (running) state.behind = judged(0).do === 'wait' ? (state.behind ?? 0) + 1 : 0
    next = judged(state.behind)
    if (running && (next.do === 'nothing' || next.do === 'when empty')) delete state.sent
    // And it stands on the city the site points at then, which for a moment, or by a mistake, is none, or not the one its build names.
    if (next.do === 'soon' && (await askJson(`${at.site}/current.json`))?.release !== site.release) next = { do: 'wait', why: 'the site does not point at the city its build names' }
    else if (next.do === 'soon') {
      // (`plan` sends out only what runs.)
      // One that has started again for this, and needs it as much as before, is left alone for a while, and longer each time.
      const what = `${installed.commit} ${site.commit} ${site.release}`
      if (state.sent?.what !== what) state.sent = { what, id: running!.id, tries: 0, rest: 0 }
      else if (state.sent.id !== running!.id) { const { tries } = state.sent; state.sent = { what, id: running!.id, tries: tries + 1, rest: Math.min(REST * 2 ** tries, 24 * REST) } }
      if (state.sent.rest > 0) { state.sent.rest--; next = { do: 'wait', why: `${next.why}, and starting again did not help` } }
    }
  }
  const word = next.do === 'soon' || next.do === 'when empty' ? `${running!.id} ${next.do}\n` : null
  if (!word) rmSync(at.ask, { force: true })
  else if (!existsSync(at.ask) || readFileSync(at.ask, 'utf8') !== word) put(at.ask, word)
  tell(`${next.do}: ${next.why}`)
  state.said = said
  keep()
  // Versions nobody needs any more. (What runs is read again: it may have started anew while an archive came. Where that
  // cannot be read, any of them may be the one.)
  const runs = here.starts()?.commit
  if (running && here.about(runs ?? '')) {
    const kept = new Set(['live', 'ask', installed.commit, runs, state.good])
    for (const old of readdirSync(at.servers)) if (!kept.has(old)) rmSync(join(at.servers, old), { recursive: true, force: true })
  }
  return next.do
}

/** Gets an offer's archive, checks it byte for byte against what its deploy says, and unpacks it to <commit>. */
async function fetched(offer: Offer, at: Here) {
  const into = join(at.servers, `${offer.commit}.new`), file = join(into, 'server.tar.gz')
  rmSync(into, { recursive: true, force: true })
  mkdirSync(into, { recursive: true })
  try {
    const got = await fetch(`${at.offers}/${offer.file}`, { signal: AbortSignal.timeout(600_000) })
    if (!got.ok) throw new Error(`${offer.file} answered ${got.status}`)
    const hash = createHash('sha256')
    let size = 0
    // (With no body at all, `fromWeb` throws: no update.)
    await pipeline(Readable.fromWeb(got.body!), new Transform({ transform(b: Buffer, _, done) { size += b.length; hash.update(b); done(size > offer.size ? new Error(`${offer.file} is longer than the ${offer.size} bytes it should be`) : null, b) } }), createWriteStream(file))
    if (size !== offer.size || hash.digest('hex') !== offer.sha256) throw new Error(`${offer.file} is not the file that was published`)
    await run('tar', ['-xzf', file, '-C', into, '--no-same-owner', '--no-same-permissions'])
    const made = join(into, nameOf(offer.commit))
    // (The server's own module may be TypeScript, #2877: the archive's bin/voxelwright-server names it.)
    const entry = existsSync(join(made, 'engine/server.ts')) ? 'engine/server.ts' : 'engine/server.mjs'
    for (const f of ['bin/voxelwright-server', 'node/bin/node', entry]) if (!existsSync(join(made, f))) throw new Error(`${offer.file} has no ${f}`)
    if (offer.serverCoreSha256 && digestOf(readFileSync(join(made, 'engine/page/core.wasm'))) !== offer.serverCoreSha256) throw new Error(`${offer.file} has another core than its deploy says`)
    writeFileSync(join(made, 'server.json'), `${JSON.stringify(offer)}\n`)
    // (Another of the same commit gives way to it: `look` puts it back if this is stopped in between.)
    const to = join(at.servers, offer.commit), old = `${to}.old`
    rmSync(old, { recursive: true, force: true })
    if (existsSync(to)) renameSync(to, old)
    renameSync(made, to)
    rmSync(old, { recursive: true, force: true })
  } finally { rmSync(into, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const only = process.argv[2]
  if (only === '--status') {
    const state: Looked = readJson(HERE.state) ?? {}, now = await machine(HERE)
    console.log(JSON.stringify({ site: state.site ?? null, needsCore: state.city?.core ?? null, separateWorlds: now.started?.apart ?? null, inPlace: now.installed?.commit ?? null, running: now.running?.commit ?? null, listed: !!now.lobby, phrase: now.lobby?.phrase ?? null, lastGood: state.good ?? null, takenBack: state.bad ?? null, said: state.said ?? [] }, null, 2))
  } else if (only === '--phrase') {
    const now = await machine(HERE)
    if (now.lobby && now.running!.commit === now.installed?.commit && /^[a-z]+-[a-z]+-[a-z]+$/.test(now.lobby.phrase ?? '')) console.log(now.lobby.phrase)
    else { console.error(`not yet: ${JSON.stringify({ inPlace: now.installed?.commit ?? null, started: now.started?.commit ?? null, answers: !!now.running, master: now.masterAnswers, listed: !!now.lobby })}`); process.exitCode = 1 }
  } else await look().catch((e) => { console.error(`nothing done: ${e.message}`); process.exitCode = 1 })
}
