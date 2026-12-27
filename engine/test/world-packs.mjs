// A shared world stands on the whole of its release (#2580): the landmarks, tunnels and place rules that ground.mjs read
// reach the core in the world's process, by the way a server really takes: serve.mjs, serve/world-host.mjs, the
// worker's workerData, world.mjs, bay.ts `hold` and `prepare`. Two small made-up releases of one tile: one has a
// tunnel, a landmark and a rules pack that repaints its building, the other has none of them. The world is asked what its cells
// are; no page and no GPU. The core must be built (npm run core).
// And a world on a release with rebuilt buildings is replayed on that release only: its file, and each realm's, is bound
// to it before anything reads or writes them (serve/world-file.mjs `bindRelease`). Such a release is served only by the
// core and with the files it names (page/building-inputs.ts), from a folder or an address, new world or old or none.
// A dedicated server with --separate-building-worlds keeps each rebuilt city in its own folder.
//
//   node test/world-packs.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AnchorZoneManager } from '../anchor-zones.mjs'
import { ground } from '../ground.mjs'
import { BUILDING_INPUTS } from '../page/building-inputs.ts'
import { place } from '../runtime/utm.ts'
import { ECHO, frame } from '../serve/protocol.mjs'
import { groundHanded } from '../serve/world-host.mjs'
import { bridgesBytes } from '../sf/bridges.mjs'
import { kerbsBytes } from '../sf/kerbs.mjs'
import { landmarksOf } from '../sf/landing.mjs'
import { landmarksBin } from '../sf/landmarks.mjs'
import { marksBytes } from '../sf/marks.mjs'
import { encodePlaceRules, SF_PLACE_RULES } from '../sf/place-rules.mjs'
import { encodeTunnels, SF_TUNNELS } from '../sf/tunnels.mjs'
import { here, serve } from './kit.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'engine-world-packs-')), sha = (b) => createHash('sha256').update(b).digest('hex')
let passed = 0
const check = (ok, what) => { assert.ok(ok, what); passed++; console.log(`  ok   ${what}`) }

// ── One tile of flat ground, with one building on it ─────────────────────
const SIZE = 2500, GROUND = 600, ROOF = 900, WALL = 8 | (3 << 8), PAINT = 166
/** The landmark, from the engine's own list; the tile is the one it stands on. */
const HERO = JSON.parse(readFileSync(new URL('../sf/heroes.json', import.meta.url), 'utf8')).find((h) => h.sort === 1)
const heroAt = place(...HERO.at), tx = Math.floor(heroAt.x / SIZE), tz = Math.floor(heroAt.z / SIZE), X = tx * SIZE, Z = tz * SIZE
const low = [X + 1900, Z + 300], high = [X + 2100, Z + 460]
function tile() {
  const gstep = 50, gw = 51, tstep = 20, tw = 126, out = []
  const i32 = (...v) => out.push(Buffer.from(new Int32Array(v).buffer)), i16 = (v, n) => out.push(Buffer.from(new Int16Array(n).fill(v).buffer))
  i32(0x31594142, X, Z, SIZE, gstep, gw, X, Z, tstep, tw, X, Z, 1, 4, 0, 0)
  i16(GROUND, gw * gw); i16(-32768, tw * tw)
  out.push(Buffer.alloc(tw * tw), Buffer.alloc(tw * tw))
  i32(0, 4, WALL, WALL, 30 | (26 << 8) | (1 << 16), ROOF)
  i32(low[0], low[1], 3, high[0], low[1], 3, high[0], high[1], 3, low[0], high[1], 7)
  return Buffer.concat(out)
}
/** A level tunnel 20 m under the ground, along x. */
const TUNNEL = { ...SF_TUNNELS[0], px_i: X + 200, pz_i: Z + 2100, px_f: 0, pz_f: 0, ux: 1, uz: 0, vx: 0, vz: 1, len: 1600, knots: [{ d: 0, y: 400, slope: 0 }, { d: 1600, y: 400, slope: 0 }] }
const RULES = Buffer.from(encodePlaceRules({ ...SF_PLACE_RULES, wallOverrides: [{ minX: low[0], maxX: high[0], minZ: low[1], maxZ: high[1], minY: GROUND, minRoof: GROUND + 50, bldgLow: low, bldgHigh: high, colour: PAINT }] }))

/** The core this checkout's servers run. */
const OWN = sha(readFileSync(join(here, 'page', 'core.wasm')))
/** Everything a rebuilt city's cells are made of beside its tiles: the landmark and the tunnel, and no road, kerb or bridge. */
const NO_MARKS = marksBytes({ covers: [], segs: [] })
const WHOLE = { 'heroes.json': Buffer.from(JSON.stringify([HERO])), 'marks-squares.bin': NO_MARKS, 'marks.bin': NO_MARKS, 'kerbs.bin': kerbsBytes([]), 'bridges.bin': bridgesBytes({}),
  'landmarks.bin': landmarksOf(Buffer.from(landmarksBin()), new Set([HERO.sort])), 'tunnels.bin': Buffer.from(encodeTunnels([TUNNEL])) }

/** Its shops and plazas, which no world reads. */
const PLACES = Buffer.from('{"this":"city\'s own"}')
/**
 * Writes a release as a folder has one; `beside` is what lies in its bay/ (rebuilt: over `WHOLE`), `survey` what its buildings
 * were made from, `pages` the core its pages load (null: built before that was pinned), `server` the core its servers run.
 */
function release(name, beside, said = {}, survey = 'survey', pages = 'core', server = OWN) {
  if (said.buildings) beside = { ...WHOLE, 'places.json': PLACES, ...beside }
  const dir = join(scratch, name), body = tile(), path = `tiles/0/${tx}_${tz}.bay`
  const buildings = said.buildings ? { version: 1, source: sha(survey), rulesSha256: said.rulesSha256, ...(pages && { coreSha256: sha(pages) }), serverCoreSha256: server, placesSha256: sha(PLACES), inputs: Object.fromEntries(BUILDING_INPUTS.map((file) => [file, sha(beside[file])])) } : undefined
  const manifest = JSON.stringify({ version: 1, buildings, frame: '10n4250', names: {}, credits: [], levels: [{ level: 0, size: SIZE, gstep: 10, sea: [], tiles: { [`${tx}_${tz}`]: { path, bytes: body.length, sha256: sha(body) } } }] })
  const id = sha(manifest), root = join(dir, 'sf', 'releases', id)
  mkdirSync(join(root, 'tiles', '0'), { recursive: true }); mkdirSync(join(dir, 'bay'))
  writeFileSync(join(root, path), body); writeFileSync(join(root, 'manifest.json'), manifest)
  writeFileSync(join(dir, 'sf', 'current.json'), JSON.stringify({ version: 1, release: id, manifest: `releases/${id}/manifest.json`, ...said }))
  // Marks of no road at all: without them a server makes the city's from whatever graphs this machine has.
  for (const [file, bytes] of Object.entries({ 'marks-squares.bin': Buffer.from(new Int32Array([0x4b52414d, 0, 0]).buffer), ...beside })) writeFileSync(join(dir, 'bay', file), bytes)
  return dir
}

/** What a world of its own, on a real server, says some cells are. */
async function cells(name, dir) {
  const server = await serve('/dev/null', ['--world', join(scratch, `${name}.log`), '--release', dir, '--release-cache', join(scratch, 'kept'), '--arrive', `${X + 1250},${GROUND + 1},${Z + 1250},0`, '--ground-wait', '30000'])
  try {
    const at = async (x, y, z) => { const r = await fetch(`${server.url}/world/at?x=${Math.round(x)}&y=${y}&z=${Math.round(z)}`); assert.equal(r.status, 200, await r.clone().text()); return r.json() }
    return { wall: await at(low[0] + 100, GROUND + 100, low[1] + 80), bore: await at(X + 1000, 410, Z + 2148), rock: await at(X + 1000, 410, Z + 1700), tower: await at(heroAt.x, GROUND + 1000, heroAt.z) }
  } finally { server.stop() }
}

// ── A world's file and the release it was made on ────────────────────────
const ruled = { [`rules-${sha(RULES)}.bin`]: RULES }, rebuilt = { buildings: 1, rulesSha256: sha(RULES) }
/** A server's flags: a release (or none: the town), and what it keeps. */
const flags = (dir, keeps) => [...keeps, ...(dir ? ['--release', dir, '--release-cache', join(scratch, 'kept'), '--arrive', `${X + 1250},${GROUND + 1},${Z + 1250},0`, '--ground-wait', '30000'] : [])]
/** The server's file: this engine's, or one in a folder of links to it, where Node must go by the links' own places since the core beside them is another. */
const served = (engine, main = 'serve.mjs') => engine ? ['--preserve-symlinks', '--preserve-symlinks-main', join(engine, main)] : [main]
/** Such a folder of links, with no core in it yet. */
function linked(name) {
  const repo = join(scratch, name), engine = join(repo, 'engine'), page = join(engine, 'page'), source = join(here, '..')
  mkdirSync(page, { recursive: true })
  for (const [from, to] of [[source, repo], [here, engine], [join(here, 'page'), page]]) for (const name of readdirSync(from)) if (!existsSync(join(to, name)) && name !== 'core.wasm') symlinkSync(join(from, name), join(to, name))
  return { repo, engine, page }
}
/** The engine's core, and one that does the same and is another. */
const cores = () => { const core = readFileSync(join(here, 'page', 'core.wasm')); return [core, Buffer.concat([core, Buffer.from([0, 5, 4]), Buffer.from('next')])] }
/** A dedicated server asks its own world by its port, so it is given one that is free. */
const portFor = async (main) => main === 'serve.mjs' ? '0' : new Promise((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(String(port))) }) })
/** What a server that must not start says. */
const refusal = (dir, keeps, engine = null, main = 'serve.mjs') => portFor(main).then((port) => new Promise((resolve, reject) => {
  const server = spawn('node', [...served(engine, main), '--port', port, '--reports', '/dev/null', ...flags(dir, keeps)], { cwd: here, stdio: ['ignore', 'pipe', 'pipe'] })
  let said = '', started = false
  const late = setTimeout(() => server.kill(), 30_000)
  server.stderr.on('data', (chunk) => { said += chunk })
  server.stdout.on('data', (chunk) => { if (String(chunk).includes('engine page on')) { started = true; server.kill() } })
  server.on('close', (code) => { clearTimeout(late); if (started || code !== 1) reject(new Error(started ? 'the server started' : `the server ended (${code}): ${said}`)); else resolve(said) })
}))
/** Every file under a folder: its bytes, and when and as which file they were written. */
const files = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => { const at = join(f.parentPath, f.name), is = statSync(at); return [at.slice(dir.length + 1), `${sha(readFileSync(at))} ${is.mtimeMs} ${is.ino}`] }).sort())
const markOf = (file) => JSON.parse(readFileSync(`${file}.release.json`, 'utf8'))
const until = async (ready, what) => { for (const end = Date.now() + 20_000; !(await ready()); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, what) }
const HOLE = [Math.round(X + 1250), GROUND - 4, Math.round(Z + 1250)]
/** A server to be asked things; `stop` waits for its files. One still up when a check fails is ended with the test. */
const up = new Set()
async function running(dir, keeps, engine = null, main = 'serve.mjs', cwd = here) {
  const server = spawn('node', [...served(engine, main), '--port', await portFor(main), '--reports', '/dev/null', ...flags(dir, keeps)], { cwd, stdio: ['ignore', 'pipe', 'inherit'] })
  up.add(server)
  const ended = new Promise((resolve) => server.on('exit', (code) => { up.delete(server); resolve(code) }))
  const port = await new Promise((resolve, reject) => { ended.then((code) => reject(new Error(`the server ended (${code})`))); server.stdout.on('data', (chunk) => { const m = /engine page on http:\/\/127\.0\.0\.1:(\d+)/.exec(String(chunk)); if (m) resolve(Number(m[1])) }) })
  const ask = async (path, method = 'GET', body = undefined) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body) }), t = await r.text(); let is; try { is = JSON.parse(t) } catch { is = t } return { status: r.status, body: is } }
  const [x0, y, z] = HOLE, open = async (at = '', x = x0) => { const r = await ask(`${at}/world/at?x=${x}&y=${y}&z=${z}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.material === 0 }
  return {
    url: `http://127.0.0.1:${port}`, ask, open, fetch: (path) => fetch(`http://127.0.0.1:${port}${path}`),
    async dig(at = '', x = x0) { assert.equal(await open(at, x), false); await ask(`${at}/world/ask`, 'POST', { by: 'check', edit: [0, x, y, z, 3, 0], release: [x, y, z] }); await until(() => open(at, x), 'the hole was not dug') },
    stop: () => { server.kill(); return ended },
  }
}

async function boundWorlds() {
  const A = release('a', ruled, rebuilt), B = release('b', ruled, rebuilt, 'another survey'), PLAIN = release('plain', {})
  const idOf = (dir) => JSON.parse(readFileSync(join(dir, 'sf', 'current.json'), 'utf8')).release, a = idOf(A), b = idOf(B)
  assert.notEqual(a, b)
  // The core this server runs, which is not the one the release pins for its pages.
  const own = OWN, mark = (release, core = own) => ({ version: 2, release, core })
  assert.notEqual(own, sha('core'))

  // Which releases have an identity, and that it is a checked one.
  assert.equal((await ground(A)).buildings, a); assert.equal((await ground(PLAIN)).buildings, null)
  const broken = (name, change) => { const dir = join(scratch, name); cpSync(A, dir, { recursive: true }); change(dir); return dir }
  const pointer = (dir, change) => { const f = join(dir, 'sf', 'current.json'), said = JSON.parse(readFileSync(f, 'utf8')); change(said); writeFileSync(f, JSON.stringify(said)) }
  const manifestOf = (dir) => join(dir, 'sf', 'releases', a, 'manifest.json')
  await assert.rejects(ground(broken('unsaid', (d) => pointer(d, (s) => { delete s.buildings }))), /building rules do not match the release/)
  await assert.rejects(ground(broken('newer', (d) => pointer(d, (s) => { s.buildings = 2 }))), /building rules do not match the release/)
  await assert.rejects(ground(broken('ruleless', (d) => pointer(d, (s) => { delete s.rulesSha256 }))), /building rules do not match the release/)
  await assert.rejects(ground(broken('edited', (d) => writeFileSync(manifestOf(d), readFileSync(manifestOf(d), 'utf8').replace('"credits":[]', '"credits":[1]')))), /manifest is not release/)
  await assert.rejects(ground(broken('gone', (d) => rmSync(manifestOf(d)))), /its manifest did not come \(404\)/)
  await assert.rejects(ground(release('unpinned', ruled, rebuilt, 'survey', null)), /before its core was pinned: build it again/)
  check(true, 'rebuilt buildings are known by a release whose manifest, pointer and rules agree, and by no other')

  // A new world and its realm are bound, and open again on their release with what was done in them.
  const dir = join(scratch, 'bound'), world = join(dir, 'world.log'), realms = join(dir, 'world.realms'), realm = join(realms, 'attic.log'), keeps = ['--world', world]
  mkdirSync(dir)
  let s = await running(A, keeps)
  assert.deepEqual(markOf(world), mark(a))
  assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: 'Attic' })).status, 201)
  assert.deepEqual(markOf(realm), mark(a))
  await s.dig(); await s.dig('/realm/attic'); await s.stop()
  const marks = [world, realm].map((f) => files(dir)[`${f.slice(dir.length + 1)}.release.json`])
  s = await running(A, keeps)
  assert.ok(await s.open()); assert.ok(await s.open('/realm/attic'))
  // Taken out, a realm's file keeps its release; its name is then free for a new one.
  assert.equal((await s.ask('/realm/attic', 'DELETE')).status, 200)
  const gone = join(realms, 'gone'), old = readdirSync(gone).find((n) => n.endsWith('.log'))
  assert.deepEqual(markOf(join(gone, old)), mark(a)); assert.ok(!existsSync(`${realm}.release.json`))
  assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: 'Attic' })).status, 201)
  assert.equal(await s.open('/realm/attic'), false, 'the new realm of that name is a new one')
  await s.stop()
  assert.equal(files(dir)['world.log.release.json'], marks[0], 'opening a bound world does not write its mark again')
  check(true, 'a new world and its realms are bound to their release, and open again on it, taken out and made anew')
  // Put back with its mark, it is what it was; without it, nothing says what it was made on.
  for (const f of [realm, `${realm}.release.json`]) rmSync(f)
  renameSync(join(gone, old), realm); renameSync(join(gone, `${old}.release.json`), `${realm}.release.json`)
  s = await running(A, keeps); assert.ok(await s.open('/realm/attic')); await s.stop()
  check(true, 'a realm put back with its mark is what it was')

  // Refused, and nothing touched: not the world, not a realm, not the half-written files a start tidies away.
  const fine = join(dir, 'world.fine'); mkdirSync(fine, { recursive: true })
  writeFileSync(join(fine, 'upload-00000000-0000-0000-0000-000000000000.tmp'), 'half'); writeFileSync(`${world}.part`, 'half'); writeFileSync(`${world}.shorter`, 'half')
  const refused = async (on, kept, why, what, under = dir, engine = null) => { const before = files(under), said = await refusal(on, kept, engine); assert.match(said, why, what); assert.deepEqual(files(under), before, `${what}: a file was touched`) }
  const other = /was made on release [0-9a-f]{12}/
  await refused(B, keeps, other, 'another rebuilt release'); await refused(PLAIN, keeps, other, 'back on the ordinary city'); await refused(null, keeps, other, 'no release at all')
  // The same survey, rules and tiles behind pages with another core: another release, by the core alone.
  const newer = release('newer-core', ruled, rebuilt, 'survey', 'another core'), of = (d) => JSON.parse(readFileSync(join(d, 'sf', 'releases', idOf(d), 'manifest.json'), 'utf8'))
  assert.notEqual(idOf(newer), a); assert.deepEqual({ ...of(newer), buildings: { ...of(newer).buildings, coreSha256: sha('core') } }, of(A))
  await refused(newer, keeps, other, 'the same city built with another core'); await refused(join(scratch, 'unpinned'), keeps, /built before its core was pinned/, 'a release with no core pinned')
  check(true, 'another release, one that differs only in its core, the ordinary city and the town are refused, and no file is touched')
  /** One change to a copy of it all, and the start that must be refused. */
  const copied = async (name, change, on, why) => { const at = join(scratch, name); cpSync(dir, at, { recursive: true }); change(join(at, 'world.log'), join(at, 'world.realms', 'attic.log')); await refused(on, ['--world', join(at, 'world.log')], why, name, at) }
  const none = /holds changes and names no release/, unread = /release\.json cannot be read/
  await copied('home-unbound', (w) => rmSync(`${w}.release.json`), A, none)
  await copied('realm-unbound', (_, r) => rmSync(`${r}.release.json`), A, none)
  await copied('realm-other', (_, r) => writeFileSync(`${r}.release.json`, JSON.stringify(mark(b))), A, other)
  await copied('realm-only', (w, r) => { rmSync(`${w}.release.json`); rmSync(w); writeFileSync(`${r}.release.json`, JSON.stringify(mark(b))) }, A, other)
  await copied('realm-rollback', (w) => rmSync(`${w}.release.json`), PLAIN, other)
  await copied('mark-cut', (w) => writeFileSync(`${w}.release.json`, '{"version":1,'), A, unread)
  await copied('mark-empty', (w) => writeFileSync(`${w}.release.json`, ''), PLAIN, unread)
  await copied('mark-newer', (w) => writeFileSync(`${w}.release.json`, JSON.stringify({ ...mark(a), version: 3 })), A, unread)
  await copied('mark-coreless', (w) => writeFileSync(`${w}.release.json`, JSON.stringify({ version: 2, release: a })), A, unread)
  await copied('mark-core-cut', (_, r) => writeFileSync(`${r}.release.json`, JSON.stringify(mark(a, own.slice(1)))), A, unread)
  // Bound before the core was recorded: which it was, nothing says.
  await copied('mark-older', (w) => writeFileSync(`${w}.release.json`, JSON.stringify({ version: 1, release: a })), A, /before the server's core was recorded/)
  await copied('mark-older-rollback', (w) => writeFileSync(`${w}.release.json`, JSON.stringify({ version: 1, release: a })), PLAIN, other)
  // The release's own pinned core is no pass either: it is not what this server ran.
  await copied('mark-of-the-pages', (w) => writeFileSync(`${w}.release.json`, JSON.stringify(mark(a, sha('core')))), A, /with the server core/)
  await copied('log-lost', (w) => rmSync(w), PLAIN, other)
  await copied('healing-only', (w) => { rmSync(`${w}.release.json`); rmSync(w); writeFileSync(`${w}.anchors.json`, '{}') }, A, none)
  check(true, 'an unbound, foreign or unreadable mark, on the world or on one realm, stops the whole server with nothing written')

  // A folder of realms with no world of its own: home is in it.
  const loft = join(scratch, 'loft'), alone = ['--realms', loft]
  s = await running(A, alone); assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: 'Cellar' })).status, 201); await s.dig(); await s.stop()
  assert.equal(markOf(join(loft, 'home.log')).release, a); assert.equal(markOf(join(loft, 'cellar.log')).release, a)
  s = await running(A, alone); assert.ok(await s.open())
  // The shops and plazas are the release's own, not this engine's, and are looked at only as a page asks for them.
  assert.equal(await (await s.fetch('/bay/places.json')).text(), String(PLACES))
  writeFileSync(join(A, 'bay', 'places.json'), 'another'); assert.equal((await s.ask('/bay/places.json')).status, 404)
  writeFileSync(join(A, 'bay', 'places.json'), PLACES); assert.equal((await s.ask('/bay/places.json')).status, 200)
  // A page finds everything the release is bound to under the release itself, and nothing by any other name.
  const shelf = `/release/releases/${a}/bay/`, at = async (name) => { const r = await s.fetch(shelf + name); return r.ok ? Buffer.from(await r.arrayBuffer()) : null }
  for (const [name, bytes] of Object.entries({ ...WHOLE, ...ruled, 'places.json': PLACES })) assert.deepEqual(await at(name), Buffer.from(bytes), name)
  for (const name of ['map.bin', 'rules.bin', 'constructor', '..%2fmanifest.json', '%2e%2e%2fmanifest.json', '%2e%2e%2f%2e%2e%2f%2e%2e%2fcurrent.json']) assert.equal(await at(name), null, name)
  // The folder's next build has other shops at /bay/: this server's stay under its release.
  mkdirSync(join(A, 'sf', 'releases', a, 'bay')); writeFileSync(join(A, 'sf', 'releases', a, 'bay', 'places.json'), PLACES)
  writeFileSync(join(A, 'bay', 'places.json'), 'another'); assert.deepEqual(await at('places.json'), PLACES); assert.equal((await s.ask('/bay/places.json')).status, 200)
  writeFileSync(join(A, 'bay', 'places.json'), PLACES); rmSync(join(A, 'sf', 'releases', a, 'bay'), { recursive: true })
  // While it runs: a mark left by a lost realm is not written over, and a sleeping realm is looked at again.
  writeFileSync(join(loft, 'lost.log.release.json'), JSON.stringify(mark(b)))
  const lost = await s.ask('/realms', 'POST', { by: 'check', name: 'Lost' })
  assert.equal(lost.status, 409); assert.match(lost.body, other); assert.ok(!existsSync(join(loft, 'lost.log'))); assert.equal(markOf(join(loft, 'lost.log')).release, b)
  writeFileSync(join(loft, 'cellar.log.release.json'), JSON.stringify(mark(b)))
  const cellar = readFileSync(join(loft, 'cellar.log')), asleep = await s.ask('/realm/cellar/world/ground')
  assert.equal(asleep.status, 409); assert.match(asleep.body, other); assert.deepEqual(readFileSync(join(loft, 'cellar.log')), cellar); assert.ok(await s.open(), 'home goes on')
  writeFileSync(join(loft, 'cellar.log.release.json'), JSON.stringify(mark(a, sha('another server core'))))
  const recored = await s.ask('/realm/cellar/world/ground')
  assert.equal(recored.status, 409); assert.match(recored.body, /with the server core/); assert.deepEqual(readFileSync(join(loft, 'cellar.log')), cellar)
  await s.stop()
  await refused(B, alone, other, 'a folder of realms on another release', loft)
  check(true, 'a folder of realms alone is bound the same way, and a realm is looked at again as it is made or woken')

  // A core put in place of the server's own while it runs: the worlds of a bound release stay on theirs, an ordinary city's swap as before.
  const { repo, engine, page } = linked('repo'), [core, next] = cores()
  const swapping = join(scratch, 'swapping'); mkdirSync(swapping)
  for (const [on, name] of [[A, 'bound'], [PLAIN, 'plain']]) {
    writeFileSync(join(page, 'core.wasm'), core)
    const log = join(swapping, `${name}.log`)
    s = await running(on, ['--world', log], engine); await s.dig()
    const kept = files(swapping)[`${name}.log`]
    writeFileSync(join(page, 'core.wasm'), next)
    const said = (await s.ask('/core/look', 'POST')).body, runs = (await s.ask('/world/ground')).body.core
    if (on === A) {
      assert.equal(said.changed, false); assert.match(said.worlds[0].error, /not swapped/); assert.deepEqual([said.core, runs], [sha(core), sha(core)])
      assert.equal(files(swapping)[`${name}.log`], kept)
    } else assert.deepEqual([said.changed, said.core, runs], [true, sha(next), sha(next)], JSON.stringify(said))
    assert.ok(await s.open()); await s.stop()
  }
  check(true, 'a running world on rebuilt buildings takes no other core, and an ordinary city does')

  // The same with no world kept at all: the server starts, has one core for as long as it runs, and writes nothing.
  for (const [on, name] of [[A, 'bound'], [PLAIN, 'plain']]) {
    writeFileSync(join(page, 'core.wasm'), core)
    const work = join(scratch, `${name}-unkept`); mkdirSync(work)
    // (Each folder's own names: the engine's are links, and a walk of them would be the whole checkout.)
    const names = () => [work, scratch, repo, engine, page].map((at) => readdirSync(at).sort()), before = names()
    s = await running(on, [], engine, 'serve.mjs', work)
    const handed = async () => { const got = []; for (const at of ['/page/core.wasm', '/engine/page/core.wasm', `/page/core.wasm?v=${own}`]) { const r = await s.fetch(at); got.push(r.ok ? sha(Buffer.from(await r.arrayBuffer())) : r.status) } return got }
    assert.equal((await s.ask('/realms')).status, 404, 'no realms are kept here')
    assert.deepEqual(await handed(), on === A ? [own, own, own] : [own, own, 410], name)
    writeFileSync(join(page, 'core.wasm'), next)
    const said = (await s.ask('/core/look', 'POST')).body
    if (on === A) {
      assert.deepEqual([said.changed, said.core, said.worlds], [false, own, []], JSON.stringify(said)); assert.match(said.error, /not swapped/)
      assert.deepEqual(await handed(), [own, own, own], 'a page opened later has the core of those before it')
    } else {
      assert.deepEqual([said.changed, said.core, said.error], [true, sha(next), undefined], JSON.stringify(said))
      assert.deepEqual(await handed(), [sha(next), sha(next), 410])
    }
    writeFileSync(join(page, 'core.wasm'), core); await s.stop()
    assert.deepEqual(names(), before, 'it wrote a file')
  }
  check(true, 'with no world and no realms, a server on rebuilt buildings starts, keeps the core it started with and writes nothing, and an ordinary city is as before')

  // Nor does a restart. What is in the world, its realm and what heals beside it are left as they were, though a start
  // on the core they were made with tidies and opens them all.
  const both = join(scratch, 'both'), log2 = join(both, 'world.log'), shed = join(both, 'world.realms', 'shed.log'), two = ['--world', log2]
  mkdirSync(both); writeFileSync(join(page, 'core.wasm'), core)
  s = await running(A, two, engine)
  assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: 'Shed' })).status, 201)
  await s.dig(); await s.dig('/realm/shed'); await s.stop()
  assert.deepEqual([markOf(log2), markOf(shed)], [mark(a), mark(a)])
  const heals = new AnchorZoneManager({ enabled: true, regenTtlMs: 1000 })
  heals.recordEdit([[HOLE[0], HOLE[0] + 1, HOLE[1], HOLE[2], 0]], () => 2, 1)
  writeFileSync(`${log2}.anchors.json`, heals.serialize()); writeFileSync(`${log2}.part`, 'half')
  const recoredHere = new RegExp(`runs core ${sha(next).slice(0, 12)}, and the buildings of release ${a} were built with core ${own.slice(0, 12)}`)
  writeFileSync(join(page, 'core.wasm'), next)
  await refused(A, two, recoredHere, 'the same release on another server core', both, engine)
  // Nor may a new world begin there, or one that holds changes and names no release, or a server that keeps none.
  const later = join(scratch, 'later'), onLater = ['--world', join(later, 'world.log')], unbound = join(scratch, 'unbound'); mkdirSync(later); mkdirSync(unbound)
  await refused(A, onLater, recoredHere, 'a new world on another server core', later, engine); assert.deepEqual(readdirSync(later), [])
  await refused(A, ['--realms', join(later, 'realms')], recoredHere, 'a new folder of realms on another server core', later, engine); assert.deepEqual(readdirSync(later), [])
  writeFileSync(join(unbound, 'world.log'), frame(ECHO, 0, Buffer.from('{}')))
  await refused(A, ['--world', join(unbound, 'world.log')], recoredHere, 'an unbound world on another server core', unbound, engine)
  await refused(A, [], recoredHere, 'no world at all on another server core', later, engine)
  // The city built again for that core is another release: its worlds are its own, and the old server is refused it.
  const C = release('for-next', ruled, rebuilt, 'survey', 'core', sha(next)), c = idOf(C)
  assert.notEqual(c, a); assert.deepEqual({ ...of(C), buildings: { ...of(C).buildings, serverCoreSha256: own } }, of(A))
  await refused(C, two, other, 'an older world on the city built for the new core', both, engine)
  s = await running(C, onLater, engine); await s.dig(); await s.stop()
  s = await running(C, onLater, engine); assert.ok(await s.open()); await s.stop()
  assert.deepEqual(markOf(join(later, 'world.log')), mark(c, sha(next)))
  const olderHere = new RegExp(`runs core ${own.slice(0, 12)}, and the buildings of release ${c} were built with core ${sha(next).slice(0, 12)}`)
  await refused(C, onLater, olderHere, 'back on the older server core', later); await refused(C, [], olderHere, 'no world, back on the older server core', later)
  check(true, 'another server core than the release names is refused for a new world, a kept one, an unbound one and none, and nothing is written')
  // One realm alone, and what heals alone, are enough where a record names another core than this server's.
  writeFileSync(join(page, 'core.wasm'), core)
  const recorded = new RegExp(`with the server core ${sha(next).slice(0, 12)}, and this server runs core ${own.slice(0, 12)}`), shedMark = readFileSync(`${shed}.release.json`)
  writeFileSync(`${shed}.release.json`, JSON.stringify(mark(a, sha(next))))
  await refused(A, two, recorded, 'one realm made on another server core', both, engine)
  writeFileSync(`${shed}.release.json`, shedMark)
  const healing = join(scratch, 'healing'); mkdirSync(healing)
  cpSync(`${log2}.anchors.json`, join(healing, 'world.log.anchors.json')); writeFileSync(join(healing, 'world.log.release.json'), JSON.stringify(mark(a, sha(next))))
  await refused(A, ['--world', join(healing, 'world.log')], recorded, 'what heals, made on another server core', healing, engine)
  check(true, 'a realm or what heals that was made with another server core stops the start, and nothing is touched')
  // The pair it was made with opens all of it again.
  s = await running(A, two, engine)
  assert.equal((await s.ask('/world/ground')).body.core, own); assert.ok(await s.open()); assert.ok(await s.open('/realm/shed')); await s.stop()
  assert.deepEqual([JSON.parse(readFileSync(`${log2}.anchors.json`, 'utf8')).cells, existsSync(`${log2}.part`)], [[], false], 'and a start does tidy them')
  // An ordinary city's world opens on whichever core, as before.
  s = await running(PLAIN, ['--world', join(swapping, 'plain.log')], engine)
  assert.equal((await s.ask('/world/ground')).body.core, own); assert.ok(await s.open()); await s.stop()
  check(true, 'the release and server core it was made with open it again, and an ordinary world opens on any core')

  // The ordinary city and the town are as they were: any file of theirs opens, and none gets a mark.
  const plain = join(scratch, 'ordinary'), log = join(plain, 'world.log'), nested = join(plain, 'world.realms', 'shed.log')
  mkdirSync(join(plain, 'world.realms'), { recursive: true })
  for (const f of [log, nested]) writeFileSync(f, frame(ECHO, 0, Buffer.from(JSON.stringify({ by: 'check', realm: { name: 'Shed', about: '' } }))))
  await refused(A, ['--world', log], none, 'an ordinary world on a rebuilt release', plain)
  for (const on of [PLAIN, null]) {
    s = await running(on, ['--world', log])
    assert.equal((await s.ask('/realms')).body.realms.find((r) => r.id === 'shed')?.name, 'Shed'); assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: on ? 'One' : 'Two' })).status, 201)
    await s.ask('/realm/shed/world/ground'); await s.stop()
  }
  assert.deepEqual(readdirSync(plain, { recursive: true }).filter((n) => n.endsWith('.release.json')), [])
  check(true, 'an ordinary world opens on the ordinary city and the town as before, with no mark, and not on a rebuilt release')
}

/** The files beside a rebuilt release: each is there and is the one its manifest names, wherever it is read from, or there is no server. */
async function boundFiles() {
  const A = join(scratch, 'a'), rules = `rules-${sha(RULES)}.bin`, all = [...BUILDING_INPUTS, rules], release = JSON.parse(readFileSync(join(A, 'sf', 'current.json'), 'utf8')).release
  const why = (file, how) => file === rules && how === 'changed' ? /rules/ : new RegExp(`${file.replaceAll('.', '\\.')} (is missing beside|is not the one|did not come)`)
  const changed = (file) => file === 'heroes.json' ? Buffer.from('[]') : Buffer.concat([WHOLE[file] ?? RULES, Buffer.alloc(4)])
  // From a folder: with no release changed, a file is taken away or put in place of another.
  const D = join(scratch, 'side-files'); cpSync(A, D, { recursive: true })
  const empty = join(scratch, 'no-world'), keeps = ['--world', join(empty, 'world.log')]; mkdirSync(empty)
  assert.equal((await ground(D, { core: () => OWN })).buildings, release)
  for (const file of all) {
    const at = join(D, 'bay', file), good = readFileSync(at)
    rmSync(at); await assert.rejects(ground(D), why(file, 'missing'), file)
    writeFileSync(at, changed(file)); await assert.rejects(ground(D), why(file, 'changed'), file)
    if (file === 'kerbs.bin') { assert.match(await refusal(D, keeps), /kerbs\.bin is not the one/); assert.match(await refusal(D, []), /kerbs\.bin is not the one/) }
    writeFileSync(at, good)
  }
  assert.deepEqual(readdirSync(empty), [])
  // An ordinary release says nothing of its files: they may change, or be gone, as ever.
  const P = join(scratch, 'plain-files'); cpSync(join(scratch, 'plain'), P, { recursive: true })
  writeFileSync(join(P, 'bay', 'kerbs.bin'), 'any'); assert.equal(String((await ground(P, { core: () => { throw new Error('asked') } })).kerbs), 'any')
  check(true, 'in a folder, a file of a rebuilt city that is missing or changed stops the start, and an ordinary city asks nothing')

  // From an address, with what a server keeps of it.
  const host = new Map(), asked = []
  const site = createServer((req, res) => { const path = req.url.split('?')[0]; asked.push(path); const body = host.get(path); res.writeHead(body ? 200 : 404).end(body) })
  await new Promise((up) => site.listen(0, '127.0.0.1', up))
  try {
    const put = (dir) => { host.clear(); for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile()) { const at = join(f.parentPath, f.name); host.set(`/${at.slice(dir.length + 1)}`, readFileSync(at)) } }
    const url = `http://127.0.0.1:${site.address().port}/sf/current.json`, fresh = (name) => join(scratch, `cache-${name}`), keptAt = (cache, file) => join(cache, `127.0.0.1_${site.address().port}`, 'bay', file)
    put(A)
    // The wrong core: nothing beside the release is asked for, and nothing is kept.
    await assert.rejects(ground(url, { cache: fresh('core'), core: () => sha('another') }), /this server runs core/)
    assert.ok(!existsSync(fresh('core'))); assert.ok(!asked.some((path) => path.startsWith('/bay/')), asked.join())
    for (const file of all) {
      const good = host.get(`/bay/${file}`), cache = fresh(file)
      host.delete(`/bay/${file}`); await assert.rejects(ground(url, { cache }), why(file, 'missing'), file)
      host.set(`/bay/${file}`, changed(file)); await assert.rejects(ground(url, { cache }), why(file, 'changed'), file)
      assert.ok(!existsSync(keptAt(cache, file)), `${file}: another one was kept`)
      host.set(`/bay/${file}`, good)
      // A kept copy that is another one is fetched again, and a good one outlives a host that changed.
      mkdirSync(join(keptAt(cache, file), '..'), { recursive: true }); writeFileSync(keptAt(cache, file), changed(file))
      assert.equal((await ground(url, { cache })).buildings, release); assert.equal(sha(readFileSync(keptAt(cache, file))), sha(good))
      host.set(`/bay/${file}`, changed(file)); assert.equal((await ground(url, { cache })).buildings, release)
      host.set(`/bay/${file}`, good)
    }
    // The next release at that address takes one other file: only that one is asked for, and it is the new one.
    const kept = fresh('next'); await ground(url, { cache: kept })
    const moved = releaseWith('a-kerb-moved', { 'kerbs.bin': kerbsBytes([{ closed: false, pts: [[X, Z], [X + 40, Z]] }]) }); put(moved); asked.length = 0
    const on = await ground(url, { cache: kept }); assert.notEqual(on.buildings, release); assert.deepEqual(on.kerbs, host.get('/bay/kerbs.bin'))
    assert.deepEqual(asked.filter((path) => all.some((file) => path === `/bay/${file}`)), ['/bay/kerbs.bin'])
    check(true, 'from an address the same, kept copies are checked each time, and another core has nothing fetched or kept')
    // And a server there: its world is made of them, and stands on the release that names them.
    put(A)
    const work = join(scratch, 'from-address'), log = join(work, 'world.log'); mkdirSync(work)
    let s = await running(url, ['--world', log]); await s.dig(); await s.stop()
    assert.equal(markOf(log).release, release)
    s = await running(url, ['--world', log]); assert.ok(await s.open()); await s.stop()
    put(moved); assert.match(await refusal(url, ['--world', log]), /was made on release/)
    check(true, 'a world served from an address opens again on the same files, and not on a release with another kerb')

    // Change the file between checking the manifest and opening the world. The fresh kerb forces an uncached request
    // after the core was checked. Neither the archive key nor the running world may use the new file.
    const { engine, page } = linked('replaced'), [core, next] = cores(), disk = join(page, 'core.wasm')
    writeFileSync(disk, core)
    const freshKerb = releaseWith('fresh-kerb', { 'kerbs.bin': kerbsBytes([{ closed: false, pts: [[X, Z], [X + 80, Z]] }]) })
    put(freshKerb)
    const id = JSON.parse(readFileSync(join(freshKerb, 'sf', 'current.json'), 'utf8')).release
    const swap = (req) => { if (req.url.split('?')[0].endsWith('/kerbs.bin')) writeFileSync(disk, next) }
    site.on('request', swap)
    const home = join(work, 'other.log')
    s = await running(url, ['--world', home, '--separate-building-worlds'], engine)
    site.off('request', swap)
    assert.equal(sha(readFileSync(disk)), sha(next))
    assert.equal((await s.ask('/world/ground')).body.core, OWN)
    await s.dig(); await s.stop()
    assert.deepEqual(markOf(join(work, 'other.rebuilt', id, OWN, 'other.log')), { version: 2, release: id, core: OWN })
    assert.ok(!existsSync(join(work, 'other.rebuilt', id, sha(next))))
    check(true, 'a changed core on disk cannot replace the one checked at startup or name the archive')
  } finally { site.closeAllConnections(); site.close() }
}
const releaseWith = (name, beside) => release(name, { ...ruled, ...beside }, rebuilt)

/** A dedicated server that follows a site from an ordinary city to rebuilt ones and back, told to keep each apart. */
async function apartWorlds() {
  const A = release('apart-a', ruled, rebuilt), B = release('apart-b', ruled, rebuilt, 'another survey'), PLAIN = release('apart-plain', {})
  const idOf = (dir) => JSON.parse(readFileSync(join(dir, 'sf', 'current.json'), 'utf8')).release
  const { engine, page } = linked('apart-repo'), [core, next] = cores(), put = (bytes) => writeFileSync(join(page, 'core.wasm'), bytes)
  const C = release('apart-c', ruled, rebuilt, 'survey', 'core', sha(next))
  const dir = join(scratch, 'apart'), world = join(dir, 'world.log'), password = join(scratch, 'apart-password'), attic = '/realm/attic', FLAG = '--separate-building-worlds'
  mkdirSync(dir); writeFileSync(password, 'a password\n')
  const keeps = ['--world', world, '--password-file', password], apart = [...keeps, FLAG], start = (on, how = apart) => running(on, how, engine, 'server.mjs')
  const door = () => { const { secret, password } = JSON.parse(readFileSync(`${world}.door.json`, 'utf8')); return { secret, password } }
  const folder = (on, bytes) => join('world.rebuilt', idOf(on), sha(bytes))
  /** What is kept of one of the worlds, by its folder; the ordinary one's is all but the others and what is the server's own. */
  const keptOf = (at) => Object.fromEntries(Object.entries(files(dir)).filter(([f]) => at ? f.startsWith(`${at}/`) : !f.startsWith('world.rebuilt/') && !f.startsWith('world.log.door.json')))
  /** Each world has a hole of its own, in its home and in a realm of the same name. */
  const homes = [{ on: PLAIN, bytes: core, at: '' }, { on: A, bytes: core, at: folder(A, core) }, { on: B, bytes: core, at: folder(B, core) }, { on: C, bytes: next, at: folder(C, next) }].map((h, i) => ({ ...h, hole: HOLE[0] + i * 20 }))
  const keepLook = async (s, h) => { const r = await fetch(`${s.url}/world/fine`, { method: 'POST', body: Buffer.from([h.hole & 255, h.hole >> 8 & 255]) }); assert.equal(r.status, 200); h.look = (await r.json()).kept }
  const holes = async (s, realm) => { const is = []; for (const h of homes) is.push(await s.open(realm, h.hole)); return is }
  const visit = async (n, first) => {
    const h = homes[n], others = homes.filter((o) => o !== h).map((o) => [o.at, keptOf(o.at)])
    put(h.bytes)
    const s = await start(h.on), only = homes.map((o) => !first && o === h)
    assert.equal((await s.ask('/world/ground')).body.core, sha(h.bytes))
    if (first) {
      assert.deepEqual((await s.ask('/realms')).body.realms.map((r) => r.id), ['home'], 'a new world has no realm of another')
      assert.deepEqual((await s.ask('/gaps')).body.gaps, [])
      assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: 'Attic' })).status, 201)
    }
    for (const realm of ['', attic]) assert.deepEqual(await holes(s, realm), only, `world ${n}${realm}: what was done in it, and nothing of another's`)
    if (first) {
      for (const realm of ['', attic]) await s.dig(realm, h.hole)
      assert.equal((await s.ask('/world/gap', 'POST', { by: 'check', cannot: [`gap ${n}`] })).status, 201)
      await keepLook(s, h)
    }
    for (const o of homes) if (o.look) assert.equal((await s.ask(`/world/fine/${o.look}`, 'HEAD')).status, o === h ? 200 : 404, 'the finer looks of things are each world\'s own')
    assert.deepEqual((await s.ask('/gaps')).body.gaps.map((g) => g.cannot[0]), [`gap ${n}`])
    await s.stop()
    for (const [at, was] of others) assert.deepEqual(keptOf(at), was, `world ${n}: a file of ${at || 'the ordinary world'} was touched`)
    if (h.at) for (const f of ['world.log', 'world.realms/attic.log']) assert.deepEqual(markOf(join(dir, h.at, f)), { version: 2, release: idOf(h.on), core: sha(h.bytes) })
    for (const f of ['world.log', 'world.log.sky.json', 'world.log.gaps.jsonl', 'world.realms/attic.log']) assert.ok(existsSync(join(dir, h.at, f)), `${f} of world ${n}`)
  }

  // Made as a server without the flag makes it, and with it the very same one.
  put(core)
  let s = await start(PLAIN, keeps)
  assert.equal((await s.ask('/realms', 'POST', { by: 'check', name: 'Attic' })).status, 201)
  for (const realm of ['', attic]) await s.dig(realm, homes[0].hole)
  await s.ask('/world/gap', 'POST', { by: 'check', cannot: ['gap 0'] }); await keepLook(s, homes[0]); await s.stop()
  const words = door()
  assert.ok(/^[0-9a-f]{64}$/.test(words.secret) && words.password)
  await visit(0, false)
  assert.ok(!existsSync(join(dir, 'world.rebuilt')), 'an ordinary city has no folder apart')
  // What heals in the ordinary world would be put into whichever city opened it.
  writeFileSync(`${world}.anchors.json`, '{"kept":"ordinary"}')
  await visit(1, true); await visit(2, true); await visit(3, true)
  await visit(1, false); await visit(2, false)
  rmSync(`${world}.anchors.json`)
  await visit(0, false); await visit(3, false); await visit(0, false)
  assert.deepEqual(door(), words, 'the key the master knows it by, and its password, are the same throughout')
  assert.deepEqual(Object.keys(files(dir)).filter((f) => f.includes('.door.json')), ['world.log.door.json'])
  assert.deepEqual(Object.keys(keptOf('')).filter((f) => f.endsWith('.release.json')), [])
  check(true, 'a server told to keep them apart has a world for each rebuilt release and core, finds each again, and leaves the ordinary one as it was')

  // Refused, with nothing touched, wherever the ordinary world would be opened on rebuilt buildings or be hidden by the flag.
  const refused = async (on, how, why, what, main = 'server.mjs', under = dir) => { const before = files(under), said = await refusal(on, how, engine, main); assert.match(said, why, what); assert.deepEqual(files(under), before, `${what}: a file was touched`) }
  put(next)
  await refused(A, apart, /this server runs core/, 'a different core cannot make another archive of the same release')
  put(core)
  await refused(A, keeps, /holds changes and names no release/, 'without the flag')
  await refused(A, [...apart, '--realms', join(dir, 'world.realms')], /--separate-building-worlds/, 'one folder of realms for every city', 'serve.mjs')
  await refused(A, ['--realms', join(dir, 'world.realms'), FLAG], /--separate-building-worlds/, 'realms alone', 'serve.mjs')
  const own = join(scratch, 'apart-own'), taken = ['--world', join(own, 'world.log')]; mkdirSync(own)
  s = await start(A, taken); await s.dig(); await s.stop()
  await refused(A, [...taken, FLAG], /was made on the rebuilt buildings of release/, 'a world on rebuilt buildings where the ordinary one is to be', 'server.mjs', own)
  // One that is there and says nothing of what it was made on is not taken for a new one.
  const mark = join(dir, homes[1].at, 'world.log.release.json'), marked = readFileSync(mark)
  rmSync(mark); await refused(A, apart, /holds changes and names no release/, 'a kept world with no mark'); writeFileSync(mark, marked)
  // A server from before the flag, which the updater may put back.
  const code = readFileSync(join(here, 'server.mjs'), 'utf8'), older = code.replace(/'separate-building-worlds': \{ type: 'boolean' \},?/, '')
  assert.notEqual(older, code); rmSync(join(engine, 'server.mjs')); writeFileSync(join(engine, 'server.mjs'), older)
  await refused(A, apart, /Unknown option '--separate-building-worlds'/, 'an older server')
  await refused(PLAIN, apart, /Unknown option '--separate-building-worlds'/, 'an older server on the ordinary city')
  check(true, 'without the flag, with a server that does not know it, or where it would hide a world, nothing starts and no file is touched')
}

try {
  // A pack the worker reads and the host does not name is lost without a word: every one of them is named.
  const reads = new Set([...readFileSync(new URL('../world.mjs', import.meta.url), 'utf8').matchAll(/\bGROUND\??\.(\w+)/g)].map((m) => m[1]))
  const hands = groundHanded({}, { wait: 1, most: 1, players: 1 })
  assert.deepEqual([...reads].filter((k) => !(k in hands)), [], 'world.mjs reads these of its ground and the host does not hand them over')
  check(reads.size > 10, `the host names all ${reads.size} things world.mjs reads of its ground`)
  assert.equal(groundHanded(null, {}), null, 'a generated town is handed no ground')

  const has = await cells('has', release('has', { [`rules-${sha(RULES)}.bin`]: RULES, 'tunnels.bin': encodeTunnels([TUNNEL]), 'heroes.json': JSON.stringify([HERO]) }, { buildings: 1, rulesSha256: sha(RULES) }))
  const not = await cells('not', release('not', { 'heroes.json': '[]' }))
  console.log(`       with: ${JSON.stringify(has)}\n       without: ${JSON.stringify(not)}`)
  check(has.wall.ground === GROUND && not.wall.ground === GROUND && not.rock.material !== 0 && has.rock.kind === not.rock.kind, 'both worlds hold the same tile')
  check(not.wall.kind === WALL && has.wall.kind === ((WALL & 15) | (PAINT << 8)), `the release's own rules paint the building's wall (${not.wall.kind} without them, ${has.wall.kind} with)`)
  check(not.bore.material !== 0 && has.bore.kind === 0, 'its tunnel is open under the ground, and solid earth where it has none')
  check(not.tower.kind === 0 && has.tower.material !== 0, 'its landmark stands 100 m up, and air is there where it has none')

  // Rules that are not the ones the pointer names never reach a world: the server's start fails (ground.mjs).
  const named = { rulesSha256: sha(RULES) }, refused = /place rules do not match release/
  await assert.rejects(ground(release('missing', {}, named)), refused)
  await assert.rejects(ground(release('cut', { [`rules-${sha(RULES)}.bin`]: RULES.subarray(0, 40) }, named)), refused)
  check(true, 'a rules pack the pointer names that is missing or cut short stops the start')
  await boundWorlds()
  await boundFiles()
  await apartWorlds()
  console.log(`world-packs: ok (${passed} checks)`)
} finally { for (const server of up) server.kill('SIGKILL'); rmSync(scratch, { recursive: true, force: true }) }
