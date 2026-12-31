// The shared server's updater (update.ts, #2386) against a site, a servers' page, a master and a machine made for it
// here: real archives over HTTP, folders in a temporary place, and a server that is only a file and an address. And
// run.ts, which holds the server's process, with small programs in the server's place.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, type BinaryLike } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sites, wild } from './front.ts'
import { run } from './run.ts'
import { ARCHIVE_WAIT, look, offerOf, plan, readOffer, readSite, REST, TRIAL, UP, type OfferSaid, type SiteSaid } from './update.ts'

const A = 'a'.repeat(12), B = 'b'.repeat(12), C = 'c'.repeat(12), CITY = '1'.repeat(64), NEXT = '2'.repeat(64)

test('a server is asked to go only as hard as the site needs', () => {
  const up = { commit: A, proto: 1, release: CITY }
  const step = ([commit, release, proto = 1]: [commit: string, release: string, proto?: number | null], installed: string, { running = up, behind = 1, bad }: { behind?: number; running?: { commit: string; proto: number; release: string } | null; bad?: string } = {}) => plan({ site: { commit, release, proto }, installed: { commit: installed }, running, behind, bad }).do
  assert.equal(step([A, CITY], A), 'nothing')
  assert.equal(step([B, CITY], A), 'nothing', 'the new server is not published yet, and pages still get in')
  assert.equal(step([B, CITY], B), 'when empty')
  assert.equal(step([B, CITY, null], B), 'when empty', 'a site from before it named its protocol')
  assert.equal(step([B, CITY, 2], B), 'soon', 'another wire')
  assert.equal(step([B, NEXT], B), 'soon', 'another city')
  assert.equal(step([B, NEXT], A), 'wait')
  assert.equal(step([B, NEXT], A, { behind: ARCHIVE_WAIT }), 'soon', 'a deploy that never published its server does not leave it on the old city')
  assert.equal(step([B, CITY, 2], A, { behind: 99 * ARCHIVE_WAIT }), 'wait', 'but nobody is thrown out where a start would change nothing')
  assert.equal(step([B, NEXT], B, { running: null }), 'nothing', 'one that is down is started by its unit')
  assert.equal(step([B, CITY], A, { running: { ...up, commit: B }, bad: B }), 'soon', 'one that was taken back goes')
})

test('what the site and its deploys say is read, and nothing else', () => {
  assert.deepEqual(readSite({ commit: A, release: CITY, proto: 3, main: 'x' } as SiteSaid), { commit: A, release: CITY, proto: 3 })
  assert.equal(readSite({ commit: A, release: CITY }).proto, null)
  for (const bad of [null, {}, { commit: '../../etc', release: CITY }, { commit: A, release: 'x' }]) assert.throws(() => readSite(bad))
  const good = { version: 1, commit: A, proto: 1, file: `voxelwright-server-${A}-linux-x64.tar.gz`, size: 10, sha256: CITY }
  assert.equal(readOffer(good, A).commit, A)
  assert.throws(() => readOffer(good, B), /another server/)
  assert.equal(readOffer(good, A).serverCoreSha256, undefined, 'a server from before its core was said')
  assert.deepEqual(readOffer(JSON.parse(JSON.stringify(offerOf(A, 1, good, Buffer.from('abc')))), A), { commit: A, proto: 1, file: good.file, size: 10, sha256: CITY, serverCoreSha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }, 'what packaging writes is what is read, with the digest of the whole core')
  for (const bad of [{ serverCoreSha256: 'x' }, { serverCoreSha256: null }, { serverCoreSha256: CITY.replace('1', 'A') }, { version: 2 }, { commit: 'main' }, { proto: '1' }, { file: '../x.tar.gz' }, { file: `voxelwright-server-${B}-linux-x64.tar.gz` }, { size: 0 }, { size: 1e10 }, { sha256: 'x' }]) assert.throws(() => readOffer({ ...good, ...bad } as OfferSaid, A), JSON.stringify(bad))
})

/** What a test may put on a machine for itself. */
interface Extras { /** Hears each address as it is asked for. */ onask?: (url: string) => void; /** The city its site is on. */ release?: string }
/** How an archive is made (`offer`): `without` one of its files, `spoil`t on the way, with a `core`, and what it `says` its core is. */
interface OfferMade { proto?: number; spoil?: boolean; without?: string; core?: string | null; says?: string | null; server?: string }
/** How a site is on a rebuilt city: `pointer` and `buildings` may be spoilt. */
interface CityMade { proto?: number; city?: string; buildings?: Record<string, unknown> | null; pointer?: Record<string, unknown> }
/** A machine with server A in place, up on CITY and listed, and a site and a servers' page that say what the test puts there. */
async function machine(t: test.TestContext, { apart = false }: { apart?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'play-update-')), /** A number is a status to answer with. */ files = new Map<string, string | number | Buffer>(), asked: string[] = [], logged: string[] = []
  const web = createServer((req, res) => {
    asked.push(req.url!); (m as typeof m & Extras).onask?.(req.url!)
    const f = files.get(req.url!), tag = Buffer.isBuffer(f) || typeof f === 'string' ? `"${createHash('sha256').update(f).digest('hex').slice(0, 8)}"` : null
    if (typeof f === 'number') return void res.writeHead(f).end()
    if (tag && req.headers['if-none-match'] === tag) return void res.writeHead(304).end()
    res.writeHead(tag ? 200 : 404, tag ? { ETag: tag } : {}).end(f)
  })
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r))
  t.after(() => { web.closeAllConnections(); web.close(); rmSync(root, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}`, servers = join(root, 'servers')
  for (const d of ['servers', 'state', 'run']) mkdirSync(join(root, d))
  mkdirSync(join(servers, A)); writeFileSync(join(servers, A, 'server.json'), JSON.stringify({ commit: A, proto: 1 }))
  symlinkSync(A, join(servers, 'live'))
  let starts = 0
  /** What run.ts writes as a start begins. */
  const begins = () => writeFileSync(m.at.running, `${m.installed()} start${++starts}${m.apart ? ' apart' : ''}\n`)
  const m = {
    root, servers, files, asked, logged,
    /** Whether the unit gives its servers --separate-building-worlds. */
    apart: false,
    at: { site: url, offers: `${url}/offers`, servers, live: join(servers, 'live'), ask: join(servers, 'ask'), state: join(root, 'state', 'state.json'), running: join(root, 'run', 'version'), world: url, master: url },
    site: (commit: string, release: string, proto = 1) => { files.set('/build.json', JSON.stringify({ commit, release, proto })); files.set('/current.json', JSON.stringify({ version: 1, release })) },
    list: (pin: string | null, more: { locked?: boolean } = {}) => files.set('/lobbies', JSON.stringify({ lobbies: pin ? [{ pin, locked: true, phrase: 'fern-gate-owl', ...more }] : [] })),
    /** What systemd and run.ts do when the server ends: the one in place starts, comes up on `release` and is listed. */
    start: (release: string) => { begins(); files.set('/world/ground', JSON.stringify({ release })); m.list(release) },
    /** It starts, and ends before it answers. */
    fail: () => { begins(); files.delete('/world/ground'); m.list(null) },
    /** The site on a city with rebuilt buildings: its pointer says so, and its manifest names the server core. Gives the release. */
    rebuilt(commit: string, core: string, { proto = 1, city = 'one', buildings = { version: 1, serverCoreSha256: sha(core), coreSha256: sha('browser') }, pointer = {} }: CityMade = {}) {
      const manifest = JSON.stringify({ version: 1, city, buildings }), release = sha(manifest)
      m.site(commit, release, proto)
      files.set('/current.json', JSON.stringify({ version: 1, release, manifest: `releases/${release}/manifest.json`, buildings: 1, ...pointer }))
      files.set(`/releases/${release}/manifest.json`, manifest)
      return release
    },
    offer(commit: string, { proto = 1, spoil = false, without = '', core = null, says = core, server = 'engine/server.ts' }: OfferMade = {}) {
      const name = `voxelwright-server-${commit}-linux-x64`, made = mkdtempSync(join(root, 'made-'))
      for (const f of ['bin/voxelwright-server', 'node/bin/node', server]) if (f !== without) { mkdirSync(join(made, name, f, '..'), { recursive: true }); writeFileSync(join(made, name, f), f) }
      writeFileSync(join(made, name, 'made'), made) // (no two are the same bytes)
      if (core) { mkdirSync(join(made, name, 'engine/page'), { recursive: true }); writeFileSync(join(made, name, 'engine/page/core.wasm'), core) }
      execFileSync('tar', ['-czf', join(made, 'x.tar.gz'), '-C', made, name])
      const bytes = readFileSync(join(made, 'x.tar.gz')), sha256 = createHash('sha256').update(bytes).digest('hex')
      if (spoil) bytes[bytes.length - 9] ^= 1
      files.set(`/offers/${name}.tar.gz`, bytes)
      files.set(`/offers/${name}.json`, JSON.stringify({ version: 1, commit, proto, file: `${name}.tar.gz`, size: bytes.length, sha256, ...(says && { serverCoreSha256: sha(says) }) }))
    },
    look: () => look(m.at, (line) => logged.push(line)),
    looks: async (n: number) => { let last!: Awaited<ReturnType<typeof look>>; for (let i = 0; i < n; i++) last = await m.look(); return last },
    installed: () => readlinkSync(m.at.live),
    word: () => (existsSync(m.at.ask) ? readFileSync(m.at.ask, 'utf8').trim() : null),
    here: () => readdirSync(servers).filter((f) => COMMITS.has(f)).sort(),
    state: () => JSON.parse(readFileSync(m.at.state, 'utf8')),
  }
  m.apart = apart
  m.site(A, CITY)
  m.start(CITY)
  return m as typeof m & Extras
}
const COMMITS = new Set([A, B, C])
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex')

test('an archive whose server is TypeScript is installed like any other (#2877)', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, CITY); m.offer(B, { server: 'engine/server.ts' })
  assert.equal(await m.look(), 'when empty')
  assert.equal(m.installed(), B)
})

test('a deploy on the same city reaches the server when nobody plays, and the old one is let go', async (t) => {
  const m = await machine(t)
  assert.equal(await m.looks(UP), 'nothing')
  m.asked.length = 0
  assert.equal(await m.look(), 'nothing')
  assert.deepEqual(m.asked.sort(), ['/build.json', '/lobbies', '/world/ground'], 'nothing new costs one short question to the site, answered "not changed"')
  m.site(B, CITY)
  assert.equal(await m.look(), 'nothing', 'its server is not published yet')
  m.offer(B)
  assert.equal(await m.look(), 'when empty')
  assert.equal(m.installed(), B)
  assert.equal(m.word(), 'start1 when empty', 'said to the start that runs, and no later one')
  assert.deepEqual(m.here(), [A, B], 'the running one keeps its files')
  // A third while friends are still in the first.
  m.site(C, CITY); m.offer(C)
  assert.equal(await m.look(), 'when empty')
  assert.deepEqual(m.here(), [A, C])
  m.start(CITY)
  assert.equal(await m.look(), 'nothing')
  assert.equal(m.word(), null)
  assert.deepEqual(m.here(), [A, C], 'the last good one stays until this one has shown itself')
  await m.looks(UP - 1)
  assert.deepEqual(m.here(), [C])
  assert.equal(m.state().good, C)
})

test('a deploy pages cannot join from is asked for at once, once its server is there', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, NEXT, 2)
  assert.equal(await m.look(), 'wait')
  assert.equal(m.word(), null)
  m.offer(B, { proto: 2 })
  assert.equal(await m.look(), 'soon')
  assert.equal(m.word(), 'start1 soon')
  m.start(NEXT)
  assert.equal(await m.looks(UP), 'nothing')
  // And one whose server never comes.
  m.site(C, CITY, 2)
  assert.equal(await m.looks(ARCHIVE_WAIT - 1), 'wait')
  assert.equal(await m.look(), 'soon')
  assert.equal(m.installed(), B)
})

test('the site going back to an earlier build takes the server with it, though it was let go here', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.offer(A); m.offer(B)
  m.site(B, NEXT)
  await m.look()
  m.start(NEXT)
  await m.looks(UP)
  assert.deepEqual(m.here(), [B])
  m.site(A, CITY)
  assert.equal(await m.look(), 'soon')
  assert.equal(m.installed(), A)
})

test('an archive that is not the one named, or not a server, changes nothing', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, CITY)
  m.offer(B, { spoil: true })
  await m.look()
  assert.match(m.logged.join('\n'), /is not the file that was published/)
  m.offer(B, { without: 'node/bin/node' })
  await m.looks(3)
  assert.equal(m.logged.filter((l) => /has no node\/bin\/node/.test(l)).length, 1, 'said once, not every minute')
  assert.equal(m.installed(), A)
  assert.deepEqual(readdirSync(m.servers).sort(), [A, 'live'], 'and leaves nothing behind')
  assert.equal(m.word(), null)
})

test('a version that does not come up well is taken back, and tried again later, less and less often', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, NEXT); m.offer(B)
  assert.equal(await m.look(), 'soon')
  m.fail()
  await m.looks(TRIAL - 1)
  assert.equal(m.installed(), B, 'it is given its time')
  await m.look()
  assert.equal(m.installed(), A)
  m.start(NEXT)
  assert.equal(await m.look(), 'nothing', 'the old server on the new city')
  assert.equal(m.installed(), A)
  await m.looks(REST)
  assert.equal(m.installed(), B, 'an hour later it is tried again: what failed may have been the city or the net')
  m.fail()
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
  assert.equal(m.state().bad.tries, 2)
  m.start(NEXT)
  await m.looks(REST + 5)
  assert.equal(m.installed(), A, 'and then after two')
  m.site(C, NEXT); m.offer(C)
  assert.equal(await m.look(), 'when empty', 'the next deploy waits for none of it')
})

test('just installed, the version in place shows itself before another takes its place', async (t) => {
  const m = await machine(t)
  m.site(B, CITY); m.offer(B)
  await m.looks(UP - 1)
  assert.equal(m.installed(), A)
  await m.look()
  assert.equal(m.installed(), B)
  assert.equal(m.state().good, A, 'there is one to go back to')
  m.fail()
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
  // And where the first one does not come up, the next is what can help.
  const n = await machine(t)
  n.fail(); n.site(B, CITY); n.offer(B)
  await n.looks(TRIAL - 1)
  assert.equal(n.installed(), A)
  await n.look()
  assert.equal(n.installed(), B)
})

test('one that answers but starts over and over, or is not listed, has not come up well', async (t) => {
  for (const how of ['over and over', 'not listed', 'listed without its password', 'one of two']) await t.test(how, async (t2) => {
    const m = await machine(t2)
    await m.looks(UP)
    m.site(B, NEXT); m.offer(B)
    await m.look()
    for (let i = 0; i < TRIAL; i++) {
      if (i === 0 || how === 'over and over') m.start(NEXT)
      if (how === 'not listed') m.list(null)
      if (how === 'listed without its password') m.list(NEXT, { locked: false })
      if (how === 'one of two') m.files.set('/lobbies', JSON.stringify({ lobbies: [{ pin: NEXT, locked: true }, { pin: NEXT, locked: true }] }))
      await m.look()
    }
    assert.equal(m.installed(), A)
    assert.match(m.word()!, / soon$/, 'and the one that still runs is told to go')
  })
})

test('nothing is held against a version while the site or the master is away, and what is here is still looked after', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, NEXT); m.offer(B)
  await m.look()
  m.fail()
  const page = m.files.get('/build.json')
  m.files.set('/build.json', 503)
  await m.looks(3 * TRIAL)
  assert.equal(m.installed(), B, 'it cannot start without the site either')
  m.files.set('/build.json', page!)
  m.files.delete('/lobbies')
  await m.looks(3 * TRIAL)
  assert.equal(m.installed(), B)
  // Both answer again, the servers' page does not: that is no reason to leave a broken one in place.
  m.list(null)
  for (const f of m.files.keys()) if (f.startsWith('/offers/')) m.files.set(f, 500)
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
})

test('stopped anywhere, the next look goes on from there', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  // Stopped between writing down what it does and moving the link: the state is of before, or says no more than is so.
  m.site(B, NEXT); m.offer(B)
  await m.look()
  const before = readFileSync(m.at.state, 'utf8')
  m.fail()
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
  rmSync(m.at.live); symlinkSync(B, m.at.live)
  await m.looks(TRIAL)
  assert.equal(m.installed(), A, 'the link not moved, the state written')
  rmSync(m.at.live); symlinkSync(B, m.at.live); writeFileSync(m.at.state, before)
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
  mkdirSync(join(m.servers, `${C}.new`))
  m.start(NEXT)
  await m.look()
  assert.equal(existsSync(join(m.servers, `${C}.new`)), false, 'a half-unpacked archive goes')
})

test('a master that comes and goes counts neither for the first version nor against it', async (t) => {
  const m = await machine(t), list = m.files.get('/lobbies')
  m.site(B, CITY); m.offer(B)
  for (let i = 0; i < 2 * TRIAL && m.installed() === A; i++) {
    if (i % 3 === 2) m.files.set('/lobbies', 503); else m.files.set('/lobbies', list!)
    await m.look()
  }
  assert.equal(m.installed(), B)
  assert.equal(m.state().good, A)
})

test('a server that answers nonsense is one that does not answer, and a better one can still take its place', async (t) => {
  for (const nonsense of ['{"release":', '[]', '{"release":"x"}', '{"release":{"toString":0}}', 'null', 'x'.repeat(2 << 20)]) await t.test(nonsense.slice(0, 20), async (t2) => {
    const m = await machine(t2)
    await m.looks(UP)
    m.site(B, NEXT); m.offer(B)
    await m.look()
    m.start(NEXT); m.files.set('/world/ground', nonsense)
    m.site(C, NEXT); m.offer(C)
    await m.look()
    assert.equal(m.installed(), C)
  })
})

test('nobody is sent out for a start that cannot help', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, NEXT); m.offer(B)
  assert.equal(await m.look(), 'soon')
  // Something it needs to come up goes away: a server that ends now could not start again.
  for (const [file, away] of [['/build.json', 503], ['/build.json', '{"commit":"x"}'], ['/current.json', 503], ['/current.json', 'x'], ['/lobbies', 503]] as [file: string, away: string | number][]) {
    const was = m.files.get(file)
    m.files.set(file, away)
    assert.equal(await m.looks(2 * ARCHIVE_WAIT), 'wait', `${file} ${away}`)
    assert.equal(m.word(), null)
    m.files.set(file, was!)
    assert.equal(await m.look(), 'soon')
  }
  // Its two files name different cities: it would start on the one it has.
  m.files.set('/current.json', JSON.stringify({ version: 1, release: CITY }))
  assert.equal(await m.looks(2 * ARCHIVE_WAIT), 'wait')
  m.files.set('/current.json', JSON.stringify({ version: 1, release: NEXT }))
  assert.equal(await m.look(), 'soon')
  // It started again and is where it was, whyever that is.
  const sent: number[] = []
  m.start(CITY)
  for (let i = 0; i < 4 * REST; i++) if (await m.look() === 'soon') { sent.push(i); m.start(CITY) }
  assert.deepEqual(sent, [REST, 3 * REST + 1], 'asked again after an hour, and then after two')
  m.start(NEXT)
  assert.equal(await m.look(), 'nothing')
  assert.equal(m.state().sent, undefined)
})

test('and the pauses hold through the looks at which nothing runs', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  // Another city, whose server is never published; and starting the old one again leaves it where it was.
  m.site(B, NEXT)
  const sent: number[] = []
  for (let i = 1; i <= 3 * REST; i++) {
    if (await m.look() !== 'soon') continue
    sent.push(i)
    m.fail(); await m.look()
    m.start(CITY)
  }
  assert.deepEqual(sent, [ARCHIVE_WAIT, ARCHIVE_WAIT + REST + 1])
})

test('one that failed has its pause counted while another version is live', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, NEXT); m.offer(B)
  await m.look()
  m.fail()
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
  m.start(NEXT)
  m.site(A, NEXT)
  await m.looks(REST)
  m.site(B, NEXT)
  await m.look()
  assert.equal(m.installed(), B)
})

test('where it cannot be read what runs, nothing is let go', async (t) => {
  const m = await machine(t)
  await m.looks(UP)
  m.site(B, CITY); m.offer(B)
  await m.look()
  m.start(CITY)
  m.site(C, CITY); m.offer(C)
  // B runs, and is neither the last good one nor the next: its mark is gone by the time C's archive has come.
  m.onask = (url: string) => { if (url.endsWith(`${C}-linux-x64.tar.gz`)) rmSync(m.at.running) }
  await m.look()
  assert.equal(m.installed(), C)
  assert.deepEqual(m.here(), [A, B, C])
})

test('whatever happens in whatever order, it never stops for good, and ends on the site\'s version', async (t) => {
  const seeds = process.env.SEEDS ? Number(process.env.SEEDS) : 12
  // The second time round some of the cities have rebuilt buildings, and each such one a core that servers have or have not.
  for (const rebuilt of [false, true]) for (let seed = 1; seed <= seeds; seed++) await t.test(`seed ${seed}${rebuilt ? ', with rebuilt cities' : ''}`, async (t2) => {
    let x = seed * 0x9e3779b9 >>> 0
    const chance = (p: number) => { x = Math.imul(x ^ x >>> 15, x | 1); x ^= x + Math.imul(x ^ x >>> 7, x | 61); return ((x ^ x >>> 14) >>> 0) / 2 ** 32 < p }
    const m = await machine(t2, { apart: rebuilt }), is = { siteUp: true, masterUp: true, playing: false, city: CITY, points: CITY, commit: A, proto: 1 }
    const how = new Map([[A, 'good']]), asked = new Map<string, number>(), cores = new Map([[A, 'one']]), /** By release. Null: an ordinary one. */ cities = new Map<string, { core: string; pointer?: string | number | Buffer } | null>([[CITY, null], [NEXT, null]])
    if (rebuilt) for (const core of ['one', 'two']) { const pointer = [m.rebuilt(A, core), m.files.get('/current.json')] as const; cities.set(pointer[0], { core, pointer: pointer[1] }) }
    writeFileSync(join(m.servers, A, 'server.json'), JSON.stringify({ commit: A, proto: 1, serverCoreSha256: sha('one') }))
    const another = (city: string) => { const others = [...cities.keys()].filter((c) => c !== city); let i = 0; while (i < others.length - 1 && chance(0.5)) i++; return others[i] }
    const stands = (commit: string, city: string) => !cities.get(city) || cores.get(commit) === cities.get(city)!.core
    let made = 0, up: { commit: string; release: string } | null = { commit: A, release: CITY }
    const write = () => {
      if (is.siteUp) { m.site(is.commit, is.city, is.proto); m.files.set('/current.json', cities.get(is.points)?.pointer ?? JSON.stringify({ version: 1, release: is.points })) } else for (const f of ['/build.json', '/current.json']) m.files.set(f, chance(0.5) ? 503 : '<html>')
      if (up) m.files.set('/world/ground', JSON.stringify({ release: up.release })); else m.files.delete('/world/ground')
      if (!is.masterUp) m.files.set('/lobbies', 502); else m.list(up && how.get(up.commit) !== 'unlisted' ? up.release : null)
    }
    /** What the unit and run.ts do: whatever is in place starts, where the site answers and the version is not broken. */
    const start = () => {
      const commit = m.installed()
      assert.ok(existsSync(join(m.servers, commit)), 'what is in place is there')
      m.start(is.points)
      up = is.siteUp && how.get(commit) !== 'broken' && stands(commit, is.points) ? { commit, release: is.points } : null
    }
    const deploy = (kind: string) => {
      is.commit = (0xc0de00 + ++made).toString(16).padStart(12, '0'); how.set(is.commit, kind)
      if (chance(0.3)) is.points = is.city = another(is.city)
      cores.set(is.commit, rebuilt && chance(0.5) ? 'two' : 'one')
      if (chance(0.2)) is.proto++
      return is.commit
    }
    const step = async () => {
      if (!up) start()
      write()
      await m.look()
      const id = readFileSync(m.at.running, 'utf8').trim().split(' ')[1], word = m.word()
      if (up) assert.ok(existsSync(join(m.servers, up.commit)), 'what runs is there')
      if (word && word.startsWith(id)) assert.ok(stands(m.installed(), is.city), 'nobody is sent out for a server that cannot stand on the city')
      if (word === `${id} soon`) { assert.ok(is.siteUp && is.masterUp, 'nobody is sent out into an outage'); const what = `${m.installed()} ${is.commit}`; asked.set(what, (asked.get(what) ?? 0) + 1) }
      if (word === `${id} soon` || (word === `${id} when empty` && !is.playing)) start()
    }
    const before: string[] = []
    for (let i = 0; i < 160; i++) {
      if (chance(0.05)) { before.push(is.commit); const c = deploy(chance(0.4) ? 'broken' : chance(0.3) ? 'unlisted' : 'good'); if (chance(0.8)) m.offer(c, { proto: is.proto, core: cores.get(c) }) }
      if (chance(0.03) && before.length) is.commit = before[before.length - 1]
      if (chance(0.06)) is.siteUp = !is.siteUp
      if (chance(0.06)) is.masterUp = !is.masterUp
      if (chance(0.03)) is.points = another(is.points)
      if (chance(0.1)) is.playing = !is.playing
      if (chance(0.04)) up = null
      await step()
    }
    // (Of the same deploy it is asked at most at first, and after one pause and then the next: 160 looks hold no more.)
    for (const [what, times] of asked) assert.ok(times <= 5, `${what}: sent out ${times} times`)
    Object.assign(is, { siteUp: true, masterUp: true, playing: false })
    const last = deploy('good')
    is.points = is.city
    cores.set(last, cities.get(is.city)?.core ?? 'one')
    m.offer(last, { proto: is.proto, core: cores.get(last) })
    for (let i = 0; i < 2 * TRIAL + 2 * UP; i++) await step()
    assert.deepEqual([m.installed(), up], [last, { commit: last, release: is.city }])
    assert.equal(m.state().good, last)
  })
})

// ── A city with rebuilt buildings, which one server core may stand on ──
/** A machine with a good A that has core `one`, still on the ordinary city. */
async function cored(t: test.TestContext, more: { apart?: boolean } = { apart: true }) {
  const m = await machine(t, more)
  writeFileSync(join(m.servers, A, 'server.json'), JSON.stringify({ commit: A, proto: 1, sha256: CITY, serverCoreSha256: sha('one') }))
  await m.looks(UP)
  return m
}
const said = (m, what: RegExp) => m.logged.filter((l: string) => what.test(l)).length

test('on the way to a rebuilt city the old server stays up until the one with its core is there', async (t) => {
  const m = await cored(t)
  const release = m.rebuilt(B, 'two')
  assert.equal(await m.looks(3 * ARCHIVE_WAIT), 'wait', 'the archive is late, and starting the old one again there cannot help')
  assert.deepEqual([m.word(), m.installed()], [null, A])
  // One that is published with another core, or says nothing of it, or says one and has another.
  for (const [how, why] of [[{ core: 'one' }, /published for b+ has another core/], [{}, /published for b+ has another core/], [{ core: 'one', says: 'two' }, /has another core than its deploy says/], [{ core: 'two', without: 'node/bin/node' }, /has no node/]] as [OfferMade, RegExp][]) {
    m.offer(B, how)
    assert.equal(await m.looks(2), 'wait')
    assert.deepEqual([m.word(), m.installed(), m.here()], [null, A, [A]], JSON.stringify(how))
    assert.match(m.logged.at(-1)!, why)
  }
  m.offer(B, { core: 'two' })
  assert.equal(await m.look(), 'soon')
  assert.deepEqual([m.installed(), m.word()], [B, 'start1 soon'])
  m.start(release)
  assert.equal(await m.looks(UP), 'nothing')
  assert.equal(m.state().good, B)
  // A later build on the same city: its server too must have the core, and pages still join the one that runs.
  m.rebuilt(C, 'two'); m.offer(C, { core: 'one' })
  assert.equal(await m.look(), 'nothing')
  assert.equal(m.installed(), B)
  m.offer(C, { core: 'two' }); m.asked.length = 0
  assert.equal(await m.look(), 'when empty')
  assert.ok(!m.asked.some((u) => /manifest|current/.test(u)), 'a city that is known is not read again')
  // And back to the ordinary city, which any core may stand on.
  m.site(A, CITY); m.offer(A)
  assert.equal(await m.look(), 'soon')
  assert.equal(m.installed(), A)
})

test('an old server that has the city\'s core goes there as it always did', async (t) => {
  const m = await cored(t)
  const release = m.rebuilt(B, 'one')
  assert.equal(await m.looks(ARCHIVE_WAIT - 1), 'wait')
  assert.equal(await m.look(), 'soon', 'the deploy never published its server')
  m.start(release)
  assert.equal(await m.look(), 'nothing')
  // Its own server fails there, and the good one that fits is put back.
  m.offer(B, { core: 'one' })
  assert.equal(await m.look(), 'when empty')
  m.fail()
  await m.looks(TRIAL)
  assert.equal(m.installed(), A)
  assert.equal(m.state().bad.commit, B)
})

test('one that fails on a rebuilt city is not replaced by one that cannot stand there', async (t) => {
  for (const [how, help] of Object.entries({
    'another archive of the same build': (m) => { m.offer(B, { core: 'two' }); return [B, m.release] },
    'the next build': (m) => { m.rebuilt(C, 'two'); m.offer(C, { core: 'two' }); return [C, m.release] },
    'the next city and core': (m) => { const r = m.rebuilt(C, 'three'); m.offer(C, { core: 'three' }); return [C, r] },
    'the site going back': (m: { site: (arg0: string, arg1: string) => void }) => { m.site(A, CITY); return [A, CITY] },
    'the same build, by itself': (m) => [B, m.release],
  })) await t.test(how, async (t2) => {
    const m = await cored(t2)
    m.release = m.rebuilt(B, 'two'); m.offer(B, { core: 'two' })
    assert.equal(await m.look(), 'soon')
    const first = JSON.parse(readFileSync(join(m.servers, B, 'server.json'), 'utf8')).sha256
    m.fail()
    await m.looks(3 * TRIAL)
    assert.deepEqual([m.installed(), m.here()], [B, [A, B]], 'A is kept for when the site goes back, and not put in place')
    assert.equal(said(m, /did not come up well, and a+ has another core/), 1, 'said once')
    // Nothing to be had: a new archive that is broken, or has the wrong core, leaves what is there.
    m.offer(B, { core: 'one' }); await m.look()
    m.offer(B, { core: 'two', without: 'engine/server.ts' }); await m.look()
    assert.deepEqual([m.installed(), JSON.parse(readFileSync(join(m.servers, B, 'server.json'), 'utf8')).sha256], [B, first])
    const [commit, release] = help(m)
    if (how.startsWith('another')) writeFileSync(join(m.servers, B, 'mark'), '')
    await m.look()
    assert.equal(m.installed(), commit)
    if (how.startsWith('another')) assert.ok(!existsSync(join(m.servers, B, 'mark')) && !existsSync(join(m.servers, `${B}.old`)), 'the other archive took its place')
    m.start(release)
    assert.equal(await m.looks(UP), 'nothing')
    assert.equal(m.state().good, commit)
  })
})

test('a rebuilt city that is not plainly said moves nothing, and is no fault of a version', async (t) => {
  const two = { version: 1, serverCoreSha256: sha('two') }
  const spoilt: Record<string, CityMade | ((m: Awaited<ReturnType<typeof machine>>, release: string) => void)> = {
    'no manifest': (m, r: string) => m.files.delete(`/releases/${r}/manifest.json`),
    'a manifest that fails': (m, r) => m.files.set(`/releases/${r}/manifest.json`, 503),
    'another manifest': (m, r) => m.files.set(`/releases/${r}/manifest.json`, JSON.stringify({ buildings: two })),
    'a manifest cut short': (m, r) => m.files.set(`/releases/${r}/manifest.json`, (m.files.get(`/releases/${r}/manifest.json`) as string).slice(0, -1)),
    'no server core': { buildings: { version: 1, coreSha256: sha('two') } },
    'a server core that is none': { buildings: { version: 1, serverCoreSha256: sha('two').toUpperCase() } },
    'buildings of another version': { buildings: { ...two, version: 2 } },
    'no buildings': { buildings: null },
    'a pointer of another version': { pointer: { buildings: 2 } },
    'a pointer elsewhere': { pointer: { manifest: '../x.json' } },
    'a pointer to another city': { pointer: { release: NEXT } },
    'no pointer': (m) => m.files.delete('/current.json'),
  }
  for (const [how, spoil] of Object.entries(spoilt)) await t.test(how, async (t2) => {
    const m = await cored(t2)
    const release = m.rebuilt(B, 'two', typeof spoil === 'object' ? spoil : {})
    if (typeof spoil === 'function') spoil(m, release)
    m.offer(B, { core: 'two' })
    assert.equal(await m.looks(2 * ARCHIVE_WAIT), 'wait')
    assert.deepEqual([m.word(), m.installed(), m.here()], [null, A, [A]])
    assert.equal(said(m, /cannot read the site: /), 1, m.logged.join('\n'))
    // It ends meanwhile, and nothing could start there: that is not held against it.
    m.fail()
    assert.equal(await m.looks(2 * TRIAL), 'wait')
    assert.deepEqual([m.installed(), m.state().trial], [A, undefined])
    // Mended, with nothing running: the right one is put in place at once, and the unit starts it.
    const mended = m.rebuilt(B, 'two')
    assert.equal(await m.look(), 'nothing')
    assert.equal(m.installed(), B)
    m.start(mended)
    await m.looks(UP)
    assert.equal(m.state().good, B)
  })
})

test('with nothing running and no server for the city, the first that fits is put in place at once', async (t) => {
  // Just installed, with none known to be good, and one in place that cannot stand on the city.
  const m = await machine(t, { apart: true }), release = m.rebuilt(B, 'two')
  m.fail()
  await m.looks(2 * TRIAL)
  assert.equal(m.installed(), A)
  m.offer(B, { core: 'two' })
  await m.look()
  assert.equal(m.installed(), B)
  m.start(release); await m.looks(UP)
  assert.equal(m.state().good, B)
  // One left alone after a failure is not left alone where nothing else can stand.
  const n = await cored(t)
  n.site(B, NEXT); n.offer(B, { core: 'two' }); await n.look(); n.fail(); await n.looks(TRIAL)
  assert.deepEqual([n.installed(), n.state().bad.commit], [A, B])
  n.rebuilt(B, 'two'); await n.look()
  assert.equal(n.installed(), B)
})

/** The versions named lose what their deploy said of their core, as those from before it did, and have this core in them (null: none; 'folder': what is no file). */
const legacy = (m, commit: string, core: string | null) => {
  const dir = join(m.servers, commit), { serverCoreSha256, ...is } = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')), file = join(dir, 'engine/page/core.wasm')
  writeFileSync(join(dir, 'server.json'), JSON.stringify(is)); rmSync(file, { recursive: true, force: true }); mkdirSync(join(file, core === 'folder' ? '' : '..'), { recursive: true })
  if (core && core !== 'folder') writeFileSync(file, core)
}

test('the core of a version whose deploy did not say it is read from its files', async (t) => {
  await t.test('the one that runs has the core', async (t2) => {
    const m = await cored(t2); legacy(m, A, 'one')
    m.rebuilt(B, 'one')
    assert.equal(await m.looks(ARCHIVE_WAIT), 'soon', 'it goes to the new city, its deploy never having put a server out')
  })
  for (const core of ['two', null, '', 'folder']) await t.test(`the one that runs has ${core === 'two' ? 'another' : `none to read (${core})`}`, async (t2) => {
    const m = await cored(t2); legacy(m, A, core)
    m.rebuilt(B, 'one')
    assert.equal(await m.looks(2 * ARCHIVE_WAIT), 'wait')
    assert.equal(m.word(), null)
    m.site(B, NEXT)
    assert.equal(await m.look(), 'soon', 'an ordinary city asks for no core')
  })
  for (const core of ['one', 'two', null]) await t.test(`the last good one has ${core}`, async (t2) => {
    const m = await cored(t2); legacy(m, A, core)
    m.rebuilt(B, 'one'); m.offer(B, { core: 'one' })
    assert.equal(await m.look(), 'soon')
    m.fail(); await m.looks(TRIAL)
    assert.equal(m.installed(), core === 'one' ? A : B)
    // On an ordinary city it is put back whatever is in it.
    const n = await cored(t2); legacy(n, A, core)
    n.site(B, NEXT); n.offer(B); await n.look(); n.fail(); await n.looks(TRIAL)
    assert.equal(n.installed(), A)
  })
  await t.test('one here already, whose archive is still the one published', async (t2) => {
    const got = (m) => m.asked.filter((u: string) => u.endsWith('.tar.gz')).length
    const m = await cored(t2)
    m.rebuilt(B, 'two'); m.offer(B, { core: 'two', says: null })
    assert.equal(await m.looks(2), 'wait', 'an archive that says nothing of its core is not fetched to find out')
    assert.equal(got(m), 0)
    m.offer(B, { core: 'two' }); await m.look(); m.fail(); await m.looks(TRIAL)
    assert.deepEqual([m.installed(), got(m)], [B, 1])
    // It has failed, and then it is one whose core has to be read, right or wrong or not there: the same archive is no help.
    for (const core of ['two', 'one', null]) { legacy(m, B, core); await m.looks(3); assert.deepEqual([m.installed(), got(m)], [B, 1], `${core}`) }
    m.offer(B, { core: 'two' }); await m.look()
    assert.equal(got(m), 2, 'another one is')
    m.start(m.rebuilt(B, 'two')); legacy(m, B, 'two')
    assert.equal(await m.looks(UP), 'nothing')
    assert.equal(m.state().good, B)
  })
})

test('nothing is done for a rebuilt city while the unit does not keep its world apart', async (t) => {
  const m = await cored(t, {})
  // Ordinary cities go on as ever on a unit from before the flag.
  m.site(B, NEXT); m.offer(B, { core: 'one' })
  assert.equal(await m.look(), 'soon')
  m.start(NEXT); await m.looks(UP)
  assert.deepEqual([m.state().good, said(m, /separate-building-worlds/)], [B, 0])
  // The site moves to a rebuilt one whose server is there, and fits.
  const release = m.rebuilt(C, 'one'); m.offer(C, { core: 'one' })
  assert.equal(await m.looks(3 * ARCHIVE_WAIT), 'wait')
  assert.deepEqual([m.installed(), m.word(), m.here()], [B, null, [B]], 'players are told nothing, and nothing is replaced')
  assert.equal(said(m, /did not have --separate-building-worlds: nothing is put in place/), 1)
  // Nor while nothing runs, or where it is not known how it is started.
  m.fail(); await m.looks(2 * TRIAL)
  assert.equal(m.installed(), B)
  m.apart = true; rmSync(m.at.running); await m.looks(2 * TRIAL)
  assert.equal(m.installed(), B)
  writeFileSync(m.at.running, `${B} start9 apartment\n`); await m.look()
  assert.equal(m.installed(), B, 'only the word itself counts')
  // The operator gives the unit the flag and starts it: the next look goes on.
  m.fail(); await m.look()
  assert.equal(m.installed(), C)
  m.start(release)
  assert.equal(await m.looks(UP), 'nothing')
  assert.equal(m.state().good, C)
  // Taken away again: a later build on that city is not put in place, and the way back to an ordinary one is open.
  m.apart = false; m.start(release)
  m.rebuilt(A, 'one'); m.offer(A, { core: 'one' })
  assert.equal(await m.look(), 'wait')
  assert.equal(m.installed(), C)
  m.site(A, CITY)
  assert.equal(await m.look(), 'soon')
  assert.equal(m.installed(), A)
})

test('one that fails while its unit does not keep worlds apart is not replaced for a rebuilt city, and is for an ordinary one', async (t) => {
  const m = await cored(t, {})
  m.site(B, NEXT); m.offer(B, { core: 'one' }); await m.look()
  m.rebuilt(B, 'one'); m.fail()
  await m.looks(2 * TRIAL)
  assert.equal(m.installed(), B)
  m.site(B, NEXT); await m.look()
  assert.equal(m.installed(), A, 'the last good one')
})

test('stopped while an archive takes another\'s place, the next look puts the old one back', async (t) => {
  const m = await cored(t)
  renameSync(join(m.servers, A), join(m.servers, `${A}.old`))
  assert.equal(await m.look(), 'nothing')
  assert.deepEqual([m.here(), m.installed()], [[A], A])
})

// ── run.ts ──
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Puts `script` in the place of A's server and runs it. */
async function held(t: test.TestContext, script: string, times: { soon?: number; end?: number; silent?: number } = {}) {
  const m = await machine(t), bin = join(m.servers, A, 'bin'), logged: string[] = []
  mkdirSync(bin); writeFileSync(join(bin, 'voxelwright-server'), `#!/usr/bin/env node\n${script}`); chmodSync(join(bin, 'voxelwright-server'), 0o755)
  const over = run(['--word', 'x'], { at: m.at, times: { every: 50, silent: 60_000, soon: 60_000, end: 60_000, ...times }, log: (l) => logged.push(l) })
  const id = () => readFileSync(m.at.running, 'utf8').trim().split(' ')[1]
  return { m, over, logged, id, ask: (word: string, to = id()) => { writeFileSync(`${m.at.ask}.x`, `${to} ${word}\n`); renameSync(`${m.at.ask}.x`, m.at.ask) }, state: () => Promise.race([over.then((code) => `ended ${code}`), wait(700).then(() => 'up')]) }
}
const LISTENS = "const { writeFileSync } = require('node:fs'); process.on('SIGHUP', () => process.exit(11)); process.on('SIGUSR2', () => process.exit(12)); process.on('SIGINT', () => process.exit(13)); setInterval(() => {}, 1000)"
const DEAF = "for (const s of ['SIGHUP', 'SIGUSR2', 'SIGINT']) process.on(s, () => {}); setInterval(() => {}, 1000)"

test('the version in place is what runs, and it is written down which start of it', async (t) => {
  const h = await held(t, "process.exit(process.argv.slice(2).join(' ') === '--word x' ? 21 : 1)")
  assert.match(readFileSync(h.m.at.running, 'utf8'), new RegExp(`^${A} [0-9a-f]{16}\\n$`))
  assert.equal(await h.over, 21)
})

test('whether the server is told to keep rebuilt cities apart is written down from its own arguments', async (t) => {
  const m = await machine(t), bin = join(m.servers, A, 'bin')
  mkdirSync(bin); writeFileSync(join(bin, 'voxelwright-server'), '#!/usr/bin/env node\nprocess.exit(process.argv.includes("--separate-building-worlds") ? 31 : 32)'); chmodSync(join(bin, 'voxelwright-server'), 0o755)
  for (const [argv, code, apart] of [[['--world', 'w', '--separate-building-worlds'], 31, true], [['--world', 'w'], 32, false], [['--about', 'x --separate-building-worlds'], 32, false]] as [argv: string[], code: number, apart: boolean][]) {
    assert.equal(await run(argv, { at: m.at, log: () => {} }), code)
    assert.match(readFileSync(m.at.running, 'utf8'), new RegExp(`^${A} [0-9a-f]{16}${apart ? ' apart' : ''}\\n$`))
  }
})

test('the updater\'s word is passed on to the start it was meant for', async (t) => {
  const h = await held(t, LISTENS)
  await wait(300)
  h.ask('soon', 'another-start')
  assert.equal(await h.state(), 'up')
  h.ask('nonsense')
  assert.equal(await h.state(), 'up')
  h.ask('when empty')
  assert.equal(await h.state(), 'ended 11')
  const s = await held(t, LISTENS)
  await wait(300)
  s.ask('soon')
  assert.equal(await s.state(), 'ended 12')
})

test('one that does not go when it said it would, or stops answering, is ended', async (t) => {
  const deaf = await held(t, DEAF, { soon: 300, end: 200 })
  await wait(300)
  deaf.ask('soon')
  assert.equal(await Promise.race([deaf.over, wait(4000)]), 1)
  assert.match(deaf.logged.join('\n'), /was told to go and is still here/)
  const hung = await held(t, DEAF, { silent: 600, end: 200 })
  await wait(900)
  assert.equal(hung.logged.length, 1, 'while it answers it is left alone')
  hung.m.files.set('/world/ground', '{"release":')
  assert.equal(await Promise.race([hung.over, wait(4000)]), 1, 'and what it says has to be an answer')
  assert.match(hung.logged.join('\n'), /has not answered/)
})

// ── front.ts ──
test('what the public Caddy already serves is read from its own words', () => {
  const site = (listen: string[], host: string) => ({ listen, routes: [{ match: [{ host: [host] }], handle: [{ handler: 'subroute', routes: [{ match: [{ host: ['deep.example.org'] }] }] }] }] })
  const config = (a: string[], b: string[]) => ({ apps: { http: { servers: { srv0: site(a, 'one.example.org'), srv1: site(b, '*.example.org') } } } })
  const named = config(['203.0.113.9:443', '[2001:db8::1]:443'], ['203.0.113.9:80'])
  assert.deepEqual(sites(named), ['http deep.example.org 80', 'https deep.example.org 443', 'https one.example.org 443'])
  assert.equal(wild(named), false)
  assert.equal(wild(config([':443'], ['203.0.113.9:80'])), true)
  assert.equal(wild(config(['203.0.113.9:443'], ['0.0.0.0:80'])), true)
  assert.equal(wild(config([':8443'], ['127.0.0.1:443'])), false)
  assert.equal(wild({}), false)
})
