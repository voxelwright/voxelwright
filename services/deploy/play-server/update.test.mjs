// The shared server's updater (update.mjs, #2386) against a site, a release page and a machine made for it here: real
// archives over HTTP, folders in a temporary place, and a server that is only a file and an address.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ARCHIVE_WAIT, failed, look, plan, readOffer, readSite, ROLLBACK } from './update.mjs'

const A = 'a'.repeat(12), B = 'b'.repeat(12), C = 'c'.repeat(12), CITY = '1'.repeat(64), NEXT = '2'.repeat(64)

test('a server is asked to go only as hard as the site needs', () => {
  const up = { commit: A, proto: 1, release: CITY }, of = (commit, proto = 1) => ({ commit, proto }), now = 10 * ARCHIVE_WAIT
  const step = (site, installed, running = up, behind = now) => plan({ site: { commit: site[0], release: site[1] }, installed, running, behind, now }).do
  assert.equal(step([A, CITY], of(A)), 'nothing')
  assert.equal(step([B, CITY], of(A)), 'nothing', 'the new server is not published yet, and pages still get in')
  assert.equal(step([B, CITY], of(B)), 'when empty')
  assert.equal(step([B, CITY], of(B, 2)), 'soon', 'another wire')
  assert.equal(step([B, NEXT], of(B)), 'soon', 'another city')
  assert.equal(step([B, NEXT], of(A)), 'wait')
  assert.equal(step([B, NEXT], of(A), up, now - ARCHIVE_WAIT), 'soon', 'a deploy that never published its server does not leave it on the old city')
  assert.equal(step([B, NEXT], of(B), null), 'nothing', 'one that is down is started by its unit')
})

test('only one that was given its time and has one to go back to is taken back', () => {
  const on = { running: null, installed: { commit: B }, previous: A, since: 1000, now: 1001 + ROLLBACK }
  assert.equal(failed(on), true)
  for (const no of [{ now: 1000 + ROLLBACK }, { previous: undefined }, { previous: B }, { since: 0 }, { running: { commit: B } }]) assert.equal(failed({ ...on, ...no }), false, JSON.stringify(no))
})

test('what the site and the release page say is read strictly', () => {
  assert.deepEqual(readSite({ commit: A, release: CITY, builds: [] }), { commit: A, release: CITY })
  for (const no of [null, {}, { commit: '../../etc', release: CITY }, { commit: A, release: 'x' }]) assert.throws(() => readSite(no))
  const good = { version: 1, commit: A, proto: 1, file: `voxelwright-server-${A}-linux-x64.tar.gz`, size: 10, sha256: CITY }
  assert.equal(readOffer(good).commit, A)
  for (const no of [{ version: 2 }, { commit: `${A}-dirty` }, { file: '../../x.tar.gz' }, { file: `voxelwright-server-${B}-linux-x64.tar.gz` }, { size: 0 }, { size: 1e12 }, { sha256: 'no' }, { proto: '1' }]) assert.throws(() => readOffer({ ...good, ...no }), JSON.stringify(no))
})

/** A machine with server A installed, up on CITY, and a site and a release page that say what the test puts there. */
async function machine(t) {
  const root = mkdtempSync(join(tmpdir(), 'play-update-')), files = new Map(), asked = []
  const web = createServer((req, res) => {
    asked.push(req.url)
    const f = files.get(req.url), tag = f && `"${createHash('sha256').update(f).digest('hex').slice(0, 8)}"`
    if (f && req.headers['if-none-match'] === tag) return void res.writeHead(304).end()
    res.writeHead(f ? 200 : 404, f ? { ETag: tag } : {}).end(f)
  })
  await new Promise((r) => web.listen(0, '127.0.0.1', r))
  t.after(() => { web.closeAllConnections(); web.close(); rmSync(root, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${web.address().port}`, signals = [], servers = join(root, 'servers')
  for (const d of ['servers', 'state']) mkdirSync(join(root, d))
  mkdirSync(join(servers, A)); writeFileSync(join(servers, A, 'server.json'), JSON.stringify({ commit: A, proto: 1 }))
  symlinkSync(join('servers', A), join(root, 'server'))
  const m = {
    root, servers, files, asked, signals,
    at: { site: url, offers: `${url}/offers`, root, state: join(root, 'state', 'state.json'), running: join(root, 'version'), world: url, signal: async (s) => { signals.push(s) }, restart: async () => { signals.push('restart') } },
    site: (commit, release) => files.set('/build.json', JSON.stringify({ commit, release })),
    /** What systemd does when the server ends: the one in place starts. */
    start: (release) => { writeFileSync(join(root, 'version'), `${readlinkSync(join(root, 'server')).split('/').at(-1)}\n`); files.set('/world/ground', JSON.stringify({ release })) },
    down: () => files.delete('/world/ground'),
    offer(commit, { proto = 1, spoil = false, without = '' } = {}) {
      const name = `voxelwright-server-${commit}-linux-x64`, made = mkdtempSync(join(root, 'made-'))
      for (const f of ['bin/voxelwright-server', 'node/bin/node', 'engine/server.mjs']) if (f !== without) { mkdirSync(join(made, name, f, '..'), { recursive: true }); writeFileSync(join(made, name, f), f) }
      execFileSync('tar', ['-czf', join(made, 'x.tar.gz'), '-C', made, name])
      const bytes = readFileSync(join(made, 'x.tar.gz')), sha256 = createHash('sha256').update(bytes).digest('hex')
      if (spoil) bytes[bytes.length - 9] ^= 1
      files.set(`/offers/${name}.tar.gz`, bytes)
      files.set('/offers/voxelwright-server-linux-x64.json', JSON.stringify({ version: 1, commit, proto, file: `${name}.tar.gz`, size: bytes.length, sha256 }))
    },
    look: (now) => look(m.at, now, () => {}),
    installed: () => readlinkSync(join(root, 'server')),
  }
  m.site(A, CITY)
  m.start(CITY)
  return m
}

test('a deploy on the same city reaches the server when nobody plays, and the old one is let go', async (t) => {
  const m = await machine(t)
  assert.equal(await m.look(1), 'nothing')
  m.asked.length = 0
  assert.equal(await m.look(2), 'nothing')
  assert.deepEqual(m.asked, ['/build.json', '/world/ground'], 'nothing new costs two short questions, and the site\'s is answered "not changed"')
  m.site(B, CITY)
  assert.equal(await m.look(3), 'nothing', 'its server is not published yet')
  m.offer(B)
  assert.equal(await m.look(4), 'when empty')
  assert.equal(m.installed(), `servers/${B}`)
  assert.deepEqual(m.signals, ['SIGHUP'])
  assert.deepEqual(readdirSync(m.servers).sort(), [A, B], 'the running one keeps its files')
  // A third while friends are still in the first.
  m.site(C, CITY); m.offer(C)
  assert.equal(await m.look(5), 'when empty')
  assert.deepEqual(readdirSync(m.servers).sort(), [A, C])
  m.start(CITY)
  assert.equal(await m.look(6), 'nothing')
  assert.deepEqual(readdirSync(m.servers), [C])
})

test('a deploy pages cannot join from is asked for at once, once its server is there', async (t) => {
  const m = await machine(t)
  m.site(B, NEXT)
  assert.equal(await m.look(1000), 'wait')
  assert.deepEqual(m.signals, [])
  m.offer(B, { proto: 2 })
  assert.equal(await m.look(2000), 'soon')
  assert.deepEqual(m.signals, ['SIGUSR2'])
  m.start(NEXT)
  assert.equal(await m.look(3000), 'nothing')
  // And one whose server never comes.
  m.site(C, CITY)
  assert.equal(await m.look(4000), 'wait')
  assert.equal(await m.look(4000 + ARCHIVE_WAIT), 'soon')
  assert.equal(m.installed(), `servers/${B}`)
})

test('an archive that is not the one named, or not a server, changes nothing', async (t) => {
  const m = await machine(t)
  m.site(B, CITY)
  m.offer(B, { spoil: true })
  await assert.rejects(m.look(1), /is not the file the release names/)
  m.offer(B, { without: 'node/bin/node' })
  await assert.rejects(m.look(2), /has no node\/bin\/node/)
  assert.equal(m.installed(), `servers/${A}`)
  assert.deepEqual(readdirSync(m.servers), [A], 'and leaves nothing behind')
  assert.deepEqual(m.signals, [])
})

test('a version that does not come up is taken back, and is not tried again', async (t) => {
  const m = await machine(t)
  m.site(B, NEXT); m.offer(B)
  assert.equal(await m.look(1000), 'soon')
  m.down()
  assert.equal(await m.look(2000), 'nothing')
  assert.equal(await m.look(2000 + ROLLBACK), 'nothing')
  assert.equal(await m.look(2001 + ROLLBACK), 'back')
  assert.equal(m.installed(), `servers/${A}`)
  assert.deepEqual(m.signals, ['SIGUSR2', 'restart'])
  m.start(NEXT)
  assert.equal(await m.look(3000 + ROLLBACK), 'nothing', 'the old server on the new city')
  assert.equal(m.installed(), `servers/${A}`)
  m.site(C, NEXT); m.offer(C)
  assert.equal(await m.look(4000 + ROLLBACK), 'when empty', 'the next deploy is')
  assert.equal(existsSync(join(m.servers, B)), false)
})
