// Rebuilt buildings on their way to a deploy (#2580): packed, pinned, restored, built and checked, in a checkout and a
// home made here. The commands are the ones CI runs. Nothing here has a real building in it.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { brotliCompressSync } from 'node:zlib'
import { BUILDING_INPUTS } from '../../engine/page/building-inputs.ts'
import { bindBuildings, shelveInputs, writtenInputs } from '../../engine/sf/building-release.mjs'
import { packFaces } from '../../engine/sf/far/codec.mjs'
import { readFarDelta } from '../../engine/sf/far/delta.mjs'
import { buildingKey, placeRulesBin } from '../../engine/sf/place-rules.mjs'

const here = import.meta.dirname, repo = join(here, '..', '..')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** One building's roof, `y` metres up, as a far band. */
const band = (y) => packFaces({ version: 1, sections: [{ layer: 'far', pos: [0, 0, 0], cell: 10, c0: [1, 0, 0], c2: [0, 0, 1], uw: [0, 0], start: 0, count: 1, runs: [{ way: 1, start: 0, count: 1, lods: Array(7).fill(1) }], lo: [0, 0, 0], hi: [5000, 500, 5000] }], styles: [], sun: null, grouped: true },
  new Uint8Array(new Uint32Array([(50 | 50 << 11 | 30 << 22) >>> 0, (y * 10 | y * 10 << 16) >>> 0, 30, 0x808080, 1]).buffer), false)
const key = buildingKey([500, 500, 800, 800]).toString(16).padStart(16, '0')
const old = band(40), raised = band(60)
/** Not sound sections: only the core reads one, and no core runs here. */
const towers = Buffer.alloc(28), plans = Buffer.from('BPL1\x01\0\0\0a plan', 'latin1')
towers.write('TWR1\x01', 'latin1'); towers.writeBigUInt64LE(BigInt(`0x${key}`), 8)

function checkout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-buildings-test-')), root = join(dir, 'checkout'), home = join(dir, 'home'), deploy = join(root, 'services', 'deploy'), sf = join(root, 'engine', 'sf')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (path, bytes) => { const file = join(dir, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); return file }
  // This checkout's own files, with a pin and a descriptor of its own.
  mkdirSync(deploy, { recursive: true }); mkdirSync(sf, { recursive: true })
  for (const name of ['buildings.mjs', 'data.mjs', 'publish.sh']) copyFileSync(join(here, name), join(deploy, name))
  symlinkSync(join(repo, 'services', 'site'), join(root, 'services', 'site'))
  for (const name of readdirSync(join(repo, 'engine'))) if (name !== 'sf') symlinkSync(join(repo, 'engine', name), join(root, 'engine', name))
  for (const name of readdirSync(join(repo, 'engine', 'sf'))) if (name !== 'pilot' && name !== 'build.mjs') symlinkSync(join(repo, 'engine', 'sf', name), join(sf, name))
  copyFileSync(join(repo, 'engine', 'sf', 'build.mjs'), join(sf, 'build.mjs'))
  const record = { path: 'far/0/0_0.far', bytes: old.length, sha256: sha(old) }
  const manifest = { version: 1, frame: '10n4250', levels: [{ tiles: {} }], far: { version: 1, size: 5000, bands: [4], ground: ['0_0'], landmarks: [], tiles: { '0_0': [record, null] } }, names: {} }
  const survey = JSON.stringify(manifest), pin = sha(survey), staged = `home/.village/engine/bay/450-city-paint/sf/releases/${pin}`
  put(`${staged}/manifest.json`, survey); put(`${staged}/far/0/0_0.far`, old)
  put(`checkout/engine/sf/pilot/releases/${pin}/manifest.json`, survey)
  put('checkout/engine/sf/pilot/current.json', JSON.stringify({ version: 1, release: pin, manifest: `releases/${pin}/manifest.json` }))
  /** A private selection. `edit(far, plan)` changes either before it is hashed. */
  const choose = (name = 'private', edit = () => {}) => {
    const far = { version: 1, source: pin, towers: sha(towers), numbers: { [key]: 1 }, tiles: { '0_0': { towers: [key], bands: [{ was: sha(old), path: record.path, bytes: raised.length, sha256: sha(raised) }, null] } }, same: [], kept: {} }
    const plan = { version: 1, source: pin, towers: { file: 'towers.twr1', sha256: sha(towers) }, plans: { file: 'plans.bpl1', sha256: sha(plans) } }
    edit(far, plan)
    const body = JSON.stringify(far) + '\n'
    put(`${name}/towers.twr1`, towers); put(`${name}/plans.bpl1`, plans); put(`${name}/${record.path}`, raised); put(`${name}/far.json`, body)
    return put(`${name}/buildings.json`, JSON.stringify({ ...plan, far: { file: 'far.json', sha256: sha(body) } }, null, 2))
  }
  /** A build of the city as sf/build.mjs leaves it: the original one, or with the selection in `from`. */
  const build = (name, from = null, { rules = null } = {}) => {
    const out = join(dir, name), at = join(out, 'sf', 'releases', pin), city = structuredClone(manifest), pointer = { version: 1, release: pin, manifest: `releases/${pin}/manifest.json` }
    cpSync(join(dir, staged), at, { recursive: true })
    const pack = rules ?? Buffer.concat([placeRulesBin({}), ...(from ? [towers, plans] : [])])
    pointer.rulesSha256 = sha(pack)
    for (const file of [...BUILDING_INPUTS, 'places.json']) put(`${name}/bay/${file}`, `its ${file}`)
    put(`${name}/bay/rules-${sha(pack)}.bin`, pack)
    if (from) {
      const bay = join(out, 'bay'), pins = { rulesSha256: sha(pack), coreSha256: sha('browser core'), serverCoreSha256: sha('full core'), ...writtenInputs(bay) }
      bindBuildings(join(out, 'sf'), pointer, city, pins, readFarDelta(from, at, manifest))
      shelveInputs(join(out, 'sf'), pointer, city, bay)
    }
    put(`${name}/sf/current.json`, JSON.stringify(pointer))
    return { out, pointer }
  }
  /** That build as deploy/assemble.mjs lays it out: sf/ at the root, and binary files as their Brotli copies alone. */
  const assembled = (name, out) => {
    const world = join(deploy, name)
    cpSync(join(out, 'sf'), world, { recursive: true }); cpSync(join(out, 'bay'), join(world, 'bay'), { recursive: true })
    for (const e of readdirSync(world, { recursive: true, withFileTypes: true })) {
      const file = join(e.parentPath, e.name)
      if (e.isFile() && /\.(bin|far)$|manifest\.json$/.test(e.name)) writeFileSync(`${file}.br`, brotliCompressSync(readFileSync(file)))
      if (e.isFile() && /\.(bin|far)$/.test(e.name)) rmSync(file)
    }
    return world
  }
  const env = { PATH: process.env.PATH, HOME: home }
  const run = (script, ...args) => { const r = spawnSync(process.execPath, [join(root, script), ...args], { encoding: 'utf8', env, cwd: root }); return { ok: r.status === 0, said: r.stdout.trim(), why: r.stderr } }
  const tool = (...args) => run('services/deploy/buildings.mjs', ...args)
  const refused = (r, why) => { assert.equal(r.ok, false, r.said); assert.match(r.why, why) }
  const descriptor = join(deploy, 'buildings.json')
  /** Packs a selection and pins it here. Restores it too, unless told not to. */
  const pinIt = (selection, { restore = true } = {}) => {
    const r = tool('pack', selection, join(dir, 'packed'))
    assert.equal(r.why, '')
    copyFileSync(join(dir, 'packed', 'buildings.json'), descriptor)
    const { tag, digest } = json(descriptor), archive = join(dir, 'packed', tag, 'data.tar')
    if (restore) assert.equal(tool('restore', archive).why, '')
    return { tag, archive, folder: join(home, '.village', 'engine', 'sf', 'buildings', digest) }
  }
  return { dir, root, home, env, deploy, pin, put, choose, build, assembled, run, tool, refused, descriptor, pinIt }
}

test('a selection packs to one archive, and only its named files are in it', (t) => {
  const c = checkout(t), selection = c.choose()
  // What else lies beside a private selection stays there.
  c.put('private/notes.txt', 'private'); c.put('private/far/0/1_0.far', 'another tile')
  const { archive, tag, folder } = c.pinIt(selection), bytes = readFileSync(archive), files = ['buildings.json', 'far.json', 'far/0/0_0.far', 'plans.bpl1', 'towers.twr1']
  assert.deepEqual(execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split('\n'), ['index.json', ...files.map((f) => `files/${f}.br`)])
  assert.equal(bytes.includes(c.dir), false, 'no path of this machine')
  for (const file of files) assert.deepEqual(readFileSync(join(folder, file)), readFileSync(join(c.dir, 'private', file)))
  assert.deepEqual(json(c.descriptor), { pin: c.pin, digest: sha(readFileSync(join(folder, 'index.json'))), tag })
  assert.equal(c.pinIt(selection).tag, tag)
  assert.deepEqual(readFileSync(archive), bytes, 'the same selection gives the same archive')
  c.refused(c.tool('pack', selection, join(c.root, 'packed')), /inside the repository/)
})

test('nothing but a selection for the pinned survey is packed', (t) => {
  const c = checkout(t)
  let n = 0
  const refuse = (why, edit, after = () => {}) => { const name = `bad${n++}`, file = c.choose(name, edit); after(name); c.refused(c.tool('pack', file, join(c.dir, 'out')), why) }
  refuse(/another survey/, (far, plan) => { plan.source = sha('older') })
  refuse(/another survey or other towers/, (far) => { far.towers = sha('older') })
  refuse(/something other than version/, (far, plan) => { plan.crowns = { file: 'crowns.crn1', sha256: sha('x') } })
  refuse(/something other than version/, (far, plan) => { plan.photos = '/home/someone/photos' })
  refuse(/must be towers\.twr1 beside it/, (far, plan) => { plan.towers.file = '../private/towers.twr1' })
  refuse(/must be plans\.bpl1 beside it/, (far, plan) => { plan.plans.file = '/etc/passwd' })
  refuse(/must be plans\.bpl1 beside it/, (far, plan) => { plan.plans.from = 'photo 12' })
  refuse(/not a BPL1 section/, (far, plan) => { plan.plans.sha256 = sha('JFIF photograph') }, (name) => c.put(`${name}/plans.bpl1`, 'JFIF photograph'))
  refuse(/towers\.twr1 changed/, () => {}, (name) => c.put(`${name}/towers.twr1`, 'another'))
  refuse(/not a skyline's record/, (far) => { far.calibration = [1, 2, 3] })
  refuse(/plain reasons/, (far) => { far.kept = { [key]: 'see /srv/private/IMG_0042.jpg' } })
  refuse(/unusable band/, (far) => { far.tiles['0_0'].bands[0].path = 'far/0/../../notes.txt' })
  refuse(/unusable band/, (far) => { far.tiles['0_0'].bands[0].photo = 'IMG 42' })
  refuse(/unusable tile/, (far) => { far.tiles['../x'] = far.tiles['0_0'] })
  refuse(/reached through a link/, () => {}, (name) => { renameSync(join(c.dir, name, 'far'), join(c.dir, `${name}-far`)); symlinkSync(join(c.dir, `${name}-far`), join(c.dir, name, 'far')) })
  // The skyline is proven against the staged survey, not taken at its word.
  refuse(/another release/, (far) => { far.tiles['0_0'].bands[0].was = sha('older band') })
  refuse(/not the release's tower/, (far) => { far.numbers = { [key]: 2 } })
  assert.equal(existsSync(join(c.dir, 'out')), false)
})

test('an archive that is not wholly the pinned one restores nothing', (t) => {
  const c = checkout(t), { archive, folder } = c.pinIt(c.choose(), { restore: false }), record = readFileSync(c.descriptor)
  const remade = (name, change, { pin = false } = {}) => {
    const work = join(c.dir, name), out = join(c.dir, `${name}.tar`)
    mkdirSync(work); execFileSync('tar', ['-xf', archive, '-C', work]); change(work)
    execFileSync('tar', ['--format', 'ustar', '-cf', out, '-C', work, 'index.json', ...readdirSync(join(work, 'files'), { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => join(e.parentPath, e.name).slice(work.length + 1))])
    const digest = sha(readFileSync(join(work, 'index.json')))
    writeFileSync(c.descriptor, pin ? JSON.stringify({ pin: c.pin, digest, tag: `sf-buildings-${digest.slice(0, 16)}` }) : record)
    return out
  }
  const reindex = (work, edit) => { const index = json(join(work, 'index.json')); edit(index); writeFileSync(join(work, 'index.json'), JSON.stringify(index)) }
  const add = (work, path, body) => { mkdirSync(dirname(join(work, 'files', path)), { recursive: true }); writeFileSync(join(work, 'files', `${path}.br`), brotliCompressSync(Buffer.from(body))) }
  const none = (out, why) => { c.refused(c.tool('restore', out), why); assert.equal(existsSync(folder), false); assert.deepEqual(readdirSync(dirname(folder)), []) }
  mkdirSync(dirname(folder), { recursive: true })
  none(remade('changed', (w) => add(w, 'plans.bpl1', 'another plan')), /plans\.bpl1 is not the file that was packed/)
  none(remade('longer', (w) => add(w, 'plans.bpl1', 'x'.repeat(1e6))), /plans\.bpl1 is not the file that was packed/)
  none(remade('unlisted', (w) => add(w, 'notes.txt', 'private')), /exactly the files its index names/)
  none(remade('missing', (w) => rmSync(join(w, 'files', 'plans.bpl1.br'))), /exactly the files its index names/)
  none(remade('linked', (w) => { rmSync(join(w, 'files', 'plans.bpl1.br')); symlinkSync('/etc/passwd', join(w, 'files', 'plans.bpl1.br')) }), /not a regular file/)
  none(remade('unpinned', (w) => reindex(w, (i) => i.files.pop())), /not the bundle deploy\/buildings\.json names/)
  // Even one somebody pinned: the whitelist holds on this side too.
  none(remade('listed', (w) => { add(w, 'notes.txt', 'private'); reindex(w, (i) => i.files.push({ path: 'notes.txt', bytes: 7, sha256: sha('private') })) }, { pin: true }), /notes\.txt, which its selection does not name/)
  none(remade('outside', (w) => reindex(w, (i) => { i.files[0].path = '../../outside' }), { pin: true }), /unusable file/)
  none(remade('older', (w) => reindex(w, (i) => { i.pin = sha('older') }), { pin: true }), /another pin/)
  writeFileSync(c.descriptor, record)
  assert.equal(c.tool('restore', archive).why, '')
})

test('a build of the pinned release takes the pinned buildings, and without the descriptor the original ones', (t) => {
  const c = checkout(t), out = c.put('out/kept', 'the build before'), { archive, folder } = c.pinIt(c.choose())
  // With --fresh-out an output that is there ends the build, right after it has decided on its buildings.
  const args = ['--br-only', 'releases/,bay/', '--out', dirname(out)], build = (...more) => c.run('engine/sf/build.mjs', ...args, ...more), said = /services\/deploy\/buildings\.json pins .*buildings\.json/
  const decided = (...more) => { const r = build('--fresh-out', ...more); c.refused(r, /Output already exists/); return r.said }
  assert.match(decided(), said)
  assert.equal(decided().includes(join(folder, 'buildings.json')), true)
  for (const trial of [['--staged', c.dir], ['--from', c.dir], ['--fast'], ['--buildings', 'mine.json']]) assert.doesNotMatch(decided(...trial), said)
  // Anything wrong stops the build before it clears its output. It never falls back to the original city.
  const stops = (why, ...more) => { c.refused(build(...more), why); assert.equal(readFileSync(out, 'utf8'), 'the build before') }
  stops(/--houses and --traits are for trials/, '--houses', 'x')
  writeFileSync(join(folder, 'plans.bpl1'), 'BPL1\x01\0\0\0b plan'); stops(/not the file that was packed/)
  assert.equal(c.tool('restore', archive).why, ''); assert.match(decided(), said, 'a spoilt restore is replaced')
  writeFileSync(join(folder, 'notes.txt'), 'x'); stops(/exactly the files its index names/)
  rmSync(folder, { recursive: true }); stops(/not restored at .*data\.mjs fetch/)
  const pinned = json(c.descriptor)
  for (const bad of ['', '{}', JSON.stringify({ ...pinned, tag: 'latest' }), JSON.stringify({ ...pinned, note: 'x' })]) { writeFileSync(c.descriptor, bad); stops(/buildings\.json/) }
  writeFileSync(c.descriptor, JSON.stringify({ ...pinned, pin: sha('older') })); stops(/is for pin/)
  rmSync(c.descriptor)
  assert.equal(decided(), '')
})

test('data.mjs fetch restores the pinned buildings from the same mirror, once, and asks for none without them', async (t) => {
  const c = checkout(t), asked = [], digest = sha('the city')
  writeFileSync(join(c.deploy, 'data.json'), JSON.stringify({ pin: c.pin, digest, tag: 'sf-data-x' }))
  c.put('home/.village/engine/sf-data.stamp.json', JSON.stringify({ pin: c.pin, digest, files: [] }))
  const mirror = createServer((req, res) => { asked.push(req.url); const file = join(c.dir, 'packed', req.url); if (existsSync(file)) res.end(readFileSync(file)); else { res.statusCode = 404; res.end() } })
  await new Promise((done) => mirror.listen(0, '127.0.0.1', done))
  t.after(() => mirror.close())
  const fetchData = async () => { try { return { ok: true, ...await promisify(execFile)(process.execPath, [join(c.deploy, 'data.mjs'), 'fetch'], { env: { ...c.env, VOXELWRIGHT_DATA_URL: `http://127.0.0.1:${mirror.address().port}` } }) } } catch (e) { return { ok: false, stderr: e.stderr } } }
  assert.match((await fetchData()).stdout, /^sf-data-x: already restored[^\n]*\n$/)
  assert.deepEqual(asked, [])
  const { tag, folder } = c.pinIt(c.choose(), { restore: false })
  assert.match((await fetchData()).stdout, /sf-buildings-\w+: restored at .*\n.*sf-data-x: already restored/s)
  assert.equal(existsSync(join(folder, 'buildings.json')), true)
  assert.match((await fetchData()).stdout, /sf-buildings-\w+: already restored/)
  assert.deepEqual(asked, [`/${tag}/data.tar`])
  rmSync(folder, { recursive: true }); rmSync(join(c.dir, 'packed'), { recursive: true })
  const gone = await fetchData()
  assert.equal(gone.ok, false); assert.match(gone.stderr, /HTTP 404/)
})

test('only the pinned city passes: built or assembled, with its own server core', (t) => {
  const c = checkout(t), selection = c.choose(), plain = c.build('plain'), full = c.put('core.wasm', 'full core'), other = c.put('other.wasm', 'another core')
  const check = (folder, ...core) => c.tool('check', folder, ...core)
  // The ordinary city, with any core. A trial's buildings are no release.
  assert.equal(check(plain.out, other).said, `${c.pin} releases/${c.pin}/manifest.json`)
  const rebuilt = c.build('rebuilt', selection), { release } = rebuilt.pointer
  c.refused(check(rebuilt.out), /no deploy\/buildings\.json pins them/)
  c.pinIt(selection)
  const answer = `${release} releases/${release}/manifest.json ${sha('full core')}`
  assert.equal(check(rebuilt.out, full).said, answer)
  assert.equal(check(c.assembled('dist-world', rebuilt.out), full).said, answer)
  c.refused(check(plain.out), /original buildings/)
  c.refused(check(rebuilt.out, other), /servers with it refuse this city/)
  // A mixed build: other rules in front of the same sections, or without one of them.
  c.refused(check(c.build('houses', selection, { rules: Buffer.concat([placeRulesBin({}), Buffer.from('HSE1'), towers, plans]) }).out), /other building rules/)
  c.refused(check(c.build('half', selection, { rules: Buffer.concat([placeRulesBin({}), towers]) }).out), /other building rules/)
  // Files changed after the build, and a manifest that lists another survey's.
  const far = join(rebuilt.out, 'sf/releases', release, 'far/0/0_0.far'), kerbs = join(rebuilt.out, 'sf/releases', release, 'bay/kerbs.bin')
  writeFileSync(far, old); c.refused(check(rebuilt.out), /another far\/0\/0_0\.far/); writeFileSync(far, raised)
  writeFileSync(kerbs, 'another'); c.refused(check(rebuilt.out), /another bay\/kerbs\.bin/); writeFileSync(kerbs, 'its kerbs.bin')
  const manifest = json(join(rebuilt.out, 'sf', rebuilt.pointer.manifest)), changed = JSON.stringify({ ...manifest, names: { '1_1': {} } }) + '\n'
  c.put(`rebuilt/sf/releases/${sha(changed)}/manifest.json`, changed)
  c.put('rebuilt/sf/current.json', JSON.stringify({ ...rebuilt.pointer, release: sha(changed), manifest: `releases/${sha(changed)}/manifest.json` }))
  c.refused(check(rebuilt.out), /in more than the pinned buildings/)
})

test('a server is packed only with the core the rebuilt city names', (t) => {
  const c = checkout(t), wanted = sha('full core'), full = c.put('core.wasm', 'full core'), other = c.put('other.wasm', 'another core')
  const offer = (name, core) => c.put(name, JSON.stringify({ version: 1, serverCoreSha256: core })), server = (...args) => c.tool('server-core', ...args)
  assert.match(server('', other, 'no such file').said, /ordinary city/)
  c.refused(server(wanted, full), /no deploy\/buildings\.json/)
  c.pinIt(c.choose())
  assert.equal(server(wanted, full, offer('a.json', wanted)).why, '')
  c.refused(server(wanted, other), /servers with it refuse this city/)
  c.refused(server(wanted, full, offer('b.json', sha('another core'))), /servers with it refuse this city/)
  c.refused(server(wanted, offer('c.json', undefined)), /servers with it refuse this city/)
  c.refused(server('', full), /named no server core/)
})

test('publish.sh asks the live site for the city it deploys, and uploads no other', (t) => {
  const c = checkout(t), log = join(c.dir, 'log'), bin = join(c.dir, 'bin'), selection = c.choose()
  writeFileSync(join(c.deploy, 'migrate.mjs'), '')
  // No network and no Cloudflare: each command only says what it was asked, and every address answers 200.
  const stub = (name, body) => { c.put(`bin/${name}`, `#!/bin/bash\necho "${name} $*" >> "${log}"\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  stub('npx', 'echo "(100%) commit"'); stub('flock', 'shift; "$@"'); stub('sleep', '')
  stub('curl', 'while (( $# )); do case $1 in -o) o=$2 ;; -D) : > "$2" ;; esac; shift; done; [[ $o == /dev/null ]] || cp dist-world-dev/current.json "$o"; echo 200')
  const publish = () => {
    rmSync(log, { force: true })
    const r = spawnSync('bash', ['publish.sh', 'dev'], { cwd: c.deploy, encoding: 'utf8', env: { ...c.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'x', GITHUB_SHA: 'commit', GITHUB_STEP_SUMMARY: join(c.dir, 'summary') } })
    return { said: r.stdout + r.stderr, log: existsSync(log) ? readFileSync(log, 'utf8') : '' }
  }
  const asks = ({ release }) => `https://dev.voxels.world/releases/${release}/manifest.json`
  const plain = c.build('plain'), rebuilt = c.build('rebuilt', selection), place = ({ out }) => { rmSync(join(c.deploy, 'dist-world-dev'), { recursive: true, force: true }); c.assembled('dist-world-dev', out) }
  place(plain)
  assert.ok(publish().log.includes(asks(plain.pointer)))
  place(rebuilt)
  const trial = publish()
  assert.match(trial.said, /no deploy\/buildings\.json pins them/); assert.equal(trial.log, '', 'stopped before the upload')
  c.pinIt(selection)
  const asked = publish().log
  assert.ok(asked.includes('npx cf deploy') && asked.includes(asks(rebuilt.pointer)))
  assert.equal(asked.includes(asks(plain.pointer)), false)
})

test('deploy.yml checks the city and its server core, with no more rights than before', () => {
  const flow = readFileSync(join(repo, '.github/workflows/deploy.yml'), 'utf8'), at = (text) => { const i = flow.indexOf(text); assert.ok(i > 0 && flow.indexOf(text, i + 1) < 0, `once: ${text}`); return i }
  const order = ['run: node sf/build.mjs --br-only releases/,bay/', 'buildings.mjs check engine/dist-sf engine/page/core.wasm', '- name: assemble deploy folders', 'server-core "$SERVER_CORE" engine/page/core.wasm', 'packages.mjs --only server', 'server-core "$SERVER_CORE" dist-packages/voxelwright-server-*.json', 'uses: actions/upload-artifact@'].map(at)
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  assert.deepEqual([...flow.matchAll(/^ +(?:contents|pull-requests|id-token|packages|actions): \w+$/gm)].map((m) => m[0].trim()), ['contents: read', 'contents: write', 'pull-requests: read', 'contents: write'])
})
