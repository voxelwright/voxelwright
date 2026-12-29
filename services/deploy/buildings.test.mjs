// A rehearsal with rebuilt buildings (#2580): packed, restored, built and checked, in a checkout and a home made here,
// and refused wherever something ships. Nothing here has a real building in it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { brotliCompressSync } from 'node:zlib'
import { tunnelsBin } from '../../engine/sf/tunnels.mjs'
import { BUILDING_INPUTS } from '../../engine/page/building-inputs.ts'
import { bindBuildings, shelveInputs, writtenInputs } from '../../engine/sf/building-release.mjs'
import { measure, packFaces } from '../../engine/sf/far/codec.mjs'
import { readFarDelta } from '../../engine/sf/far/delta.mjs'
import { buildingKey, placeRulesBin } from '../../engine/sf/place-rules.mjs'

const here = import.meta.dirname, repo = join(here, '..', '..')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** One building's roof, `y` metres up, as a far band. */
function band(y) {
  const frame = { pos: [0, 0, 0], cell: 10, c0: [1, 0, 0], c2: [0, 0, 1] }
  const words = [(50 | 50 << 11 | 30 << 22) >>> 0, (y * 10 | y * 10 << 16) >>> 0, 30, 0x808080, 1]
  const roof = { layer: 'far', ...frame, uw: [0, 0], start: 0, count: 1, ...measure(words, frame, 0) }
  return packFaces({ version: 1, sections: [roof], styles: [], sun: null, grouped: true }, new Uint8Array(new Uint32Array(words).buffer), false)
}
const key = buildingKey([500, 500, 800, 800]).toString(16).padStart(16, '0')
const old = band(40), raised = band(60)
/** Not sound sections: only the core reads one, and no core runs here. */
const towers = Buffer.alloc(21), plans = Buffer.from('BPL1\x01\0\0\0a plan', 'latin1')
towers.write('TWR1\x01', 'latin1'); towers.writeBigUInt64LE(BigInt(`0x${key}`), 8)

const other = buildingKey([1000, 1500, 1300, 1800]).toString(16).padStart(16, '0')
function crown(id) {
  const bytes = Buffer.alloc(33)
  bytes.write('CRN1\x01', 'latin1')
  bytes.writeBigUInt64LE(BigInt(`0x${id}`), 8)
  return bytes
}

/** `city`: the generated buildings its release holds (#2844). */
function checkout(t, city = null) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-buildings-test-')), root = join(dir, 'checkout'), home = join(dir, 'home'), deploy = join(root, 'services', 'deploy'), sf = join(root, 'engine', 'sf')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (path, bytes) => { const file = join(dir, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); return file }
  // This checkout's own files, with a pin of its own.
  mkdirSync(deploy, { recursive: true }); mkdirSync(sf, { recursive: true })
  for (const name of ['assemble.mjs', 'buildings.mjs', 'data.mjs', 'publish.sh', 'carry.mjs', 'landing.mjs', 'public-routes.mjs', 'world-launch.mjs', 'worker.mjs', 'access.mjs', 'feedback-store.mjs', 'jev-classifier.mjs', 'encoding.mjs', 'not-found.mjs']) copyFileSync(join(here, name), join(deploy, name))
  symlinkSync(join(repo, 'services', 'site'), join(root, 'services', 'site'))
  for (const name of readdirSync(join(repo, 'engine'))) if (name !== 'sf') symlinkSync(join(repo, 'engine', name), join(root, 'engine', name))
  for (const name of readdirSync(join(repo, 'engine', 'sf'))) if (!['pilot', 'build.mjs', 'landmarks', 'landmarks.mjs', 'heroes.json'].includes(name)) symlinkSync(join(repo, 'engine', 'sf', name), join(sf, name))
  copyFileSync(join(repo, 'engine', 'sf', 'build.mjs'), join(sf, 'build.mjs'))
  copyFileSync(join(repo, 'engine/sf/landmarks.mjs'), join(sf, 'landmarks.mjs'))
  put('checkout/engine/sf/heroes.json', '[]')
  put('checkout/engine/sf/landmarks/landmarks.bin', 'its landmarks.bin')
  const record = { path: 'far/0/0_0.far', bytes: old.length, sha256: sha(old) }
  const manifest = { version: 1, frame: '10n4250', levels: [{ tiles: {} }], far: { version: 1, size: 5000, bands: [4], ground: ['0_0'], landmarks: [], tiles: { '0_0': [record, null] } }, names: {}, ...(city ? { houses: { path: 'houses/city.hse', bytes: city.length, sha256: sha(city), whole: true, houses: 2, buildings: 2, survey: sha('survey') } } : {}) }
  const survey = JSON.stringify(manifest), pin = sha(survey), staged = `home/.village/engine/bay/450-city-paint/sf/releases/${pin}`
  put(`${staged}/manifest.json`, survey); put(`${staged}/far/0/0_0.far`, old)
  if (city) put(`${staged}/houses/city.hse`, city)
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
  const build = (name, from = null, { rules = null, seen = null, view = {}, mark = {} } = {}) => {
    const out = join(dir, name), at = join(out, 'sf', 'releases', pin), next = structuredClone(manifest), pointer = { version: 1, release: pin, manifest: `releases/${pin}/manifest.json`, ...mark }
    cpSync(join(dir, staged), at, { recursive: true })
    const pack = rules ?? Buffer.concat([placeRulesBin({}), ...(from ? [towers, plans] : [])])
    pointer.rulesSha256 = sha(pack)
    for (const file of [...BUILDING_INPUTS, 'places.json']) put(`${name}/bay/${file}`, `its ${file}`)
    put(`${name}/bay/heroes.json`, '[]')
    put(`${name}/bay/tunnels.bin`, tunnelsBin())
    put(`${name}/bay/rules-${sha(pack)}.bin`, pack)
    if (from) {
      const bay = join(out, 'bay'), pins = { rulesSha256: sha(pack), coreSha256: sha('browser core'), serverCoreSha256: sha('full core'), ...writtenInputs(bay) }
      bindBuildings(join(out, 'sf'), pointer, next, pins, readFarDelta(from, at, manifest))
      shelveInputs(join(out, 'sf'), pointer, next, bay)
    }
    put(`${name}/sf/current.json`, JSON.stringify(pointer))
    put(`${name}/sf/index.html`, '<html></html>')
    // A rebuilt landing names the city's new manifest without the full download list.
    const cut = {}
    for (const file of BUILDING_INPUTS) {
      const body = `cut ${file}`
      cut[file] = sha(body)
      put(`${name}/landing/bay/${file}.br`, brotliCompressSync(body))
    }
    // Of a generated city it has the few buildings it can see (sf/landing.mjs `rulesSeen`).
    const own = seen ? Buffer.concat([placeRulesBin({}), seen]) : pack
    put(`${name}/landing/view-0a.json`, JSON.stringify({ realm: { pinned: { ...pointer, rulesSha256: sha(own), ...view }, bay: { cut, ...(seen ? { houses: { bytes: seen.length, sha256: sha(seen), of: sha(city) } } : {}) } } }))
    put(`${name}/landing/bay/rules-${sha(own)}.bin.br`, brotliCompressSync(own))
    put(`${name}/landing/current.json`, JSON.stringify(from ? pointer : { version: 1, release: pin, manifest: `releases/${pin}/manifest.json` }))
    put(`${name}/landing/${pointer.manifest}`, readFileSync(join(out, 'sf', pointer.manifest)))
    put(`${name}/landing/${pointer.manifest}.br`, brotliCompressSync(readFileSync(join(out, 'sf', pointer.manifest))))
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
  const run = (more, script, ...args) => { const r = spawnSync(process.execPath, [join(root, script), ...args], { encoding: 'utf8', env: { ...env, ...more }, cwd: root }); return { ok: r.status === 0, said: r.stdout.trim(), why: r.stderr } }
  const TOOL = 'services/deploy/buildings.mjs', tool = (...args) => run({}, TOOL, ...args)
  const refused = (r, why) => { assert.equal(r.ok, false, r.said); assert.match(r.why, why) }
  const descriptor = join(dir, 'packed', 'buildings.json'), SF_BUILDINGS = { SF_BUILDINGS: descriptor }
  /** The same command, opted in. */
  const opted = (...args) => run(SF_BUILDINGS, TOOL, ...args)
  /** Packs a selection. Restores it too, unless told not to. */
  const pack = (selection, { restore = true } = {}) => {
    assert.equal(tool('pack', selection, join(dir, 'packed')).why, '')
    const { tag, digest } = json(descriptor), archive = join(dir, 'packed', tag, 'data.tar')
    if (restore) assert.equal(opted('restore').why, '')
    return { tag, archive, folder: join(home, '.village', 'engine', 'sf', 'buildings', digest) }
  }
  return { dir, root, home, env, deploy, pin, put, choose, build, assembled, run, tool, opted, refused, descriptor, SF_BUILDINGS, pack }
}

test('a selection packs to one archive, and only its named files are in it', (t) => {
  const c = checkout(t), selection = c.choose()
  // What else lies beside a private selection stays there.
  c.put('private/notes.txt', 'private'); c.put('private/far/0/1_0.far', 'another tile')
  const { archive, tag, folder } = c.pack(selection), bytes = readFileSync(archive), files = ['buildings.json', 'far.json', 'far/0/0_0.far', 'plans.bpl1', 'towers.twr1']
  assert.deepEqual(execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split('\n'), ['index.json', ...files.map((f) => `files/${f}.br`)])
  assert.equal(bytes.includes(c.dir), false, 'no path of this machine')
  for (const file of files) assert.deepEqual(readFileSync(join(folder, file)), readFileSync(join(c.dir, 'private', file)))
  assert.deepEqual(json(c.descriptor), { pin: c.pin, digest: sha(readFileSync(join(folder, 'index.json'))), tag })
  assert.equal(c.pack(selection).tag, tag)
  assert.deepEqual(readFileSync(archive), bytes, 'the same selection gives the same archive')
  c.refused(c.tool('pack', selection, join(c.root, 'packed')), /inside the repository/)
})

test('nothing but a selection for the pinned survey is packed', (t) => {
  const c = checkout(t)
  let n = 0
  const refuse = (why, edit, after = () => {}) => { const name = `bad${n++}`, file = c.choose(name, edit); after(name); c.refused(c.tool('pack', file, join(c.dir, 'out')), why) }
  refuse(/another survey/, (far, plan) => { plan.source = sha('older') })
  refuse(/another survey or other roofs/, (far) => { far.towers = sha('older') })
  refuse(/another survey or other roofs/, (far) => { far.crowns = sha('other roof') })
  refuse(/something other than version/, (far, plan) => { plan.photos = '/home/someone/photos' })
  refuse(/must be towers\.twr1 beside it/, (far, plan) => { plan.towers.file = '../private/towers.twr1' })
  refuse(/must be plans\.bpl1 beside it/, (far, plan) => { plan.plans.file = '/etc/passwd' })
  refuse(/must be plans\.bpl1 beside it/, (far, plan) => { plan.plans.from = 'photo 12' })
  refuse(/not a BPL1 section/, (far, plan) => { plan.plans.sha256 = sha('JFIF photograph') }, (name) => c.put(`${name}/plans.bpl1`, 'JFIF photograph'))
  refuse(/towers\.twr1 changed/, () => {}, (name) => c.put(`${name}/towers.twr1`, 'another'))
  refuse(/not a skyline's record/, (far) => { far.calibration = [1, 2, 3] })
  refuse(/held roofs/, (far) => { far.kept = { [key]: 'see /srv/private/IMG_0042.jpg' } })
  refuse(/unusable band/, (far) => { far.tiles['0_0'].bands[0].path = 'far/0/../../notes.txt' })
  refuse(/unusable band/, (far) => { far.tiles['0_0'].bands[0].photo = 'IMG 42' })
  refuse(/unusable tile/, (far) => { far.tiles['../x'] = far.tiles['0_0'] })
  refuse(/reached through a link/, () => {}, (name) => { renameSync(join(c.dir, name, 'far'), join(c.dir, `${name}-far`)); symlinkSync(join(c.dir, `${name}-far`), join(c.dir, name, 'far')) })
  // The skyline is proven against the staged survey, not taken at its word.
  refuse(/another release/, (far) => { far.tiles['0_0'].bands[0].was = sha('older band') })
  refuse(/not the release's tower/, (far) => { far.numbers = { [key]: 2 } })
  assert.equal(existsSync(join(c.dir, 'out')), false)
})

test('a crown can stand alone or beside tiers, in the same order in the archive, city and server', (t) => {
  const c = checkout(t)
  for (const both of [false, true]) {
    const name = both ? 'together' : 'crown', bytes = crown(both ? other : key)
    c.put(`${name}/crowns.crn1`, bytes)
    const selection = c.choose(name, (far, plan) => {
      plan.crowns = { file: 'crowns.crn1', sha256: sha(bytes) }
      far.crowns = sha(bytes)
      if (both) far.same.push(other)
      else { delete plan.towers; delete far.towers }
    })
    const { folder } = c.pack(selection)
    assert.deepEqual(readFileSync(join(folder, 'crowns.crn1')), bytes)
    assert.equal(existsSync(join(folder, 'towers.twr1')), both)
    const rules = Buffer.concat([placeRulesBin({}), ...(both ? [towers] : []), bytes, plans])
    const { out } = c.build(`city-${name}`, selection, { rules })
    const proof = c.opted('check', out, c.put('full.wasm', 'full core'))
    assert.ok(proof.ok, proof.why)
  }
})

test('a rehearsal refuses a missing skyline, a stale crown or a roof still held by the bake', (t) => {
  const c = checkout(t), reject = (file, why) => c.refused(c.tool('pack', file, join(c.dir, 'packed')), why)
  const missing = c.choose('missing'), plan = json(missing)
  delete plan.far
  writeFileSync(missing, JSON.stringify(plan))
  reject(missing, /requires a matching skyline/)
  delete plan.towers
  writeFileSync(missing, JSON.stringify(plan))
  c.pack(missing) // Floor plans alone need no skyline.
  const held = c.choose('held', (far, plan) => {
    const bytes = crown(other)
    c.put('held/crowns.crn1', bytes)
    plan.crowns = { file: 'crowns.crn1', sha256: sha(bytes) }
    far.crowns = sha(bytes)
    far.kept[other] = 'first view'
  })
  reject(held, /held roofs/)
  const stale = c.choose('stale', (far, plan) => {
    const bytes = crown(other)
    c.put('stale/crowns.crn1', bytes)
    plan.crowns = { file: 'crowns.crn1', sha256: sha(bytes) }
    far.crowns = sha(crown(key))
    far.same = [other]
  })
  reject(stale, /another survey or other roofs/)
})

test('an archive that is not wholly the packed one restores nothing', (t) => {
  const c = checkout(t), { archive, folder } = c.pack(c.choose(), { restore: false }), record = readFileSync(c.descriptor), packed = readFileSync(archive)
  /** The archive changed, in the place of the packed one. With `own`, under a descriptor of its own too. */
  const none = (name, change, why, { own = false } = {}) => {
    const work = join(c.dir, name)
    mkdirSync(work); writeFileSync(archive, packed); execFileSync('tar', ['-xf', archive, '-C', work]); change(work)
    const digest = sha(readFileSync(join(work, 'index.json'))), tag = `sf-buildings-${digest.slice(0, 16)}`, at = own ? join(c.dir, 'packed', tag, 'data.tar') : archive
    mkdirSync(dirname(at), { recursive: true })
    execFileSync('tar', ['--format', 'ustar', '-cf', at, '-C', work, 'index.json', ...readdirSync(join(work, 'files'), { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => join(e.parentPath, e.name).slice(work.length + 1))])
    writeFileSync(c.descriptor, own ? JSON.stringify({ pin: c.pin, digest, tag }) : record)
    c.refused(c.opted('restore'), why); assert.equal(existsSync(folder), false); assert.deepEqual(readdirSync(dirname(folder)), [])
  }
  const reindex = (work, edit) => { const index = json(join(work, 'index.json')); edit(index); writeFileSync(join(work, 'index.json'), JSON.stringify(index)) }
  const add = (work, path, body) => { mkdirSync(dirname(join(work, 'files', path)), { recursive: true }); writeFileSync(join(work, 'files', `${path}.br`), brotliCompressSync(Buffer.from(body))) }
  mkdirSync(dirname(folder), { recursive: true })
  none('changed', (w) => add(w, 'plans.bpl1', 'another plan'), /plans\.bpl1 is not the file that was packed/)
  none('longer', (w) => add(w, 'plans.bpl1', 'x'.repeat(1e6)), /plans\.bpl1 is not the file that was packed/)
  none('unlisted', (w) => add(w, 'notes.txt', 'private'), /exactly the files its index names/)
  none('missing', (w) => rmSync(join(w, 'files', 'plans.bpl1.br')), /exactly the files its index names/)
  none('linked', (w) => { rmSync(join(w, 'files', 'plans.bpl1.br')); symlinkSync('/etc/passwd', join(w, 'files', 'plans.bpl1.br')) }, /not a regular file/)
  none('unpinned', (w) => reindex(w, (i) => i.files.pop()), /not the archive packed with this buildings\.json/)
  // Even one with a descriptor of its own: the whitelist holds on this side too.
  none('listed', (w) => { add(w, 'notes.txt', 'private'); reindex(w, (i) => i.files.push({ path: 'notes.txt', bytes: 7, sha256: sha('private') })) }, /notes\.txt, which its selection does not name/, { own: true })
  none('outside', (w) => reindex(w, (i) => { i.files[0].path = '../../outside' }), /unusable file/, { own: true })
  none('older', (w) => reindex(w, (i) => { i.pin = sha('older') }), /another pin/, { own: true })
  writeFileSync(c.descriptor, record); writeFileSync(archive, packed)
  assert.equal(c.opted('restore').why, '')
})

/** Every place a descriptor and its archive could lie in a checkout. None of them may turn anything on. */
const leaveInRepo = (c, { tag, archive }) => {
  for (const at of ['services/deploy', 'engine/sf', 'engine/sf/pilot', '.']) {
    copyFileSync(c.descriptor, join(c.root, at, 'buildings.json'))
    c.put(`checkout/${at}/${tag}/data.tar`, readFileSync(archive))
  }
}

test('only SF_BUILDINGS turns a build on, never a file in the repository', (t) => {
  const c = checkout(t), kept = c.put('out/kept', 'the build before'), out = dirname(kept), packed = c.pack(c.choose()), { folder } = packed
  leaveInRepo(c, packed)
  // With --fresh-out an output that is there ends the build, right after it has decided on its buildings.
  const placed = c.put('placed.mjs', "export const placedThings = () => [{ id: 'a', box: [0, 0, 1, 1], look: () => ({ held: [true], clear: [] }) }]")
  const BUILD = 'engine/sf/build.mjs', plain = ['--br-only', 'releases/,bay/', '--out', out], args = [...plain, '--placed-things', placed], said = /rebuilt buildings/
  const decided = (env, ...more) => { const r = c.run(env, BUILD, ...args, '--fresh-out', ...more); c.refused(r, /Output already exists/); return r.said }
  for (const env of [{}, { SF_BUILDINGS: '' }, { CI: 'true', GITHUB_ACTIONS: 'true' }]) assert.equal(decided(env), '')
  assert.equal(decided({}, '--fast'), '')
  // An ordinary build needs no module, and one it names has to be there.
  c.refused(c.run({}, BUILD, ...plain, '--fresh-out'), /Output already exists/)
  c.refused(c.run({}, BUILD, ...plain, '--placed-things', join(c.dir, 'gone.mjs'), '--fresh-out'), /is not a file/)
  assert.ok(decided(c.SF_BUILDINGS).includes(`SF_BUILDINGS gives ${join(folder, 'buildings.json')}`))
  // Anything wrong stops the build before it clears its output. It never falls back to the original city.
  const stops = (why, env = c.SF_BUILDINGS, ...more) => { const r = c.run(env, BUILD, ...args, ...more); c.refused(r, why); assert.doesNotMatch(r.said, said); assert.equal(readFileSync(kept, 'utf8'), 'the build before') }
  for (const key of ['CI', 'GITHUB_ACTIONS']) stops(/CI builds only the ordinary city/, { ...c.SF_BUILDINGS, [key]: 'true' })
  stops(/absolute path/, { SF_BUILDINGS: 'packed/buildings.json' }); stops(/absolute path/, { SF_BUILDINGS: '1' })
  stops(/outside the repository/, { SF_BUILDINGS: join(c.deploy, 'buildings.json') })
  stops(/names no file/, { SF_BUILDINGS: join(c.dir, 'gone.json') })
  for (const flag of ['--buildings', '--fast', '--staged', '--from', '--far', '--houses', '--traits', '--graphs']) stops(/leave out --/, c.SF_BUILDINGS, flag, c.dir)
  // Whoever starts the build says what stands in the city, however the buildings are named.
  const unsaid = [[[], /need --placed-things <module>/], [['--placed-things'], /need --placed-things <module>/], [['--placed-things', join(c.dir, 'gone.mjs')], /is not a file/],
    [['--placed-things', c.put('empty.mjs', 'export const placedThings = () => []')], /lists nothing/], [['--placed-things', c.put('bad.mjs', 'export const')], /cannot be loaded/]]
  for (const [env, how] of [[c.SF_BUILDINGS, []], [{}, ['--buildings', join(folder, 'buildings.json')]]]) for (const [more, why] of unsaid) {
    c.refused(c.run(env, BUILD, ...plain, ...how, ...more), why); assert.equal(readFileSync(kept, 'utf8'), 'the build before')
  }
  for (const more of [[], ['--out', join(c.root, 'engine', 'dist-sf')]]) c.refused(c.run(c.SF_BUILDINGS, BUILD, ...more), /an --out of its own/)
  writeFileSync(join(folder, 'plans.bpl1'), 'BPL1\x01\0\0\0b plan'); stops(/not the file that was packed/)
  assert.equal(c.opted('restore').why, ''); assert.match(decided(c.SF_BUILDINGS), said, 'a spoilt restore is replaced')
  writeFileSync(join(folder, 'notes.txt'), 'x'); stops(/exactly the files its index names/)
  rmSync(folder, { recursive: true }); stops(/not restored at .*buildings\.mjs restore/)
  const record = json(c.descriptor)
  for (const bad of ['', '{}', JSON.stringify({ ...record, tag: 'latest' }), JSON.stringify({ ...record, note: 'x' })]) { writeFileSync(c.descriptor, bad); stops(/buildings\.json is not/) }
  writeFileSync(c.descriptor, JSON.stringify({ ...record, pin: sha('older') })); stops(/is for pin/)
})

test('data.mjs fetch asks for nothing of the rebuilt buildings, and restore reads only the archive beside the descriptor', (t) => {
  const c = checkout(t), digest = sha('the city'), packed = c.pack(c.choose(), { restore: false })
  leaveInRepo(c, packed)
  writeFileSync(join(c.deploy, 'data.json'), JSON.stringify({ pin: c.pin, digest, tag: 'sf-data-x' }))
  c.put('home/.village/engine/sf-data.stamp.json', JSON.stringify({ pin: c.pin, digest, files: [] }))
  // A mirror nobody listens on: any request fails.
  for (const env of [{}, c.SF_BUILDINGS]) assert.match(c.run({ ...env, VOXELWRIGHT_DATA_URL: 'http://127.0.0.1:9' }, 'services/deploy/data.mjs', 'fetch').said, /^sf-data-x: already restored[^\n]*$/)
  c.refused(c.tool('restore'), /SF_BUILDINGS is not set/)
  assert.equal(existsSync(packed.folder), false)
  assert.match(c.opted('restore').said, /5 files restored/)
  assert.equal(existsSync(join(packed.folder, 'buildings.json')), true)
  assert.doesNotMatch(readFileSync(join(here, 'buildings.mjs'), 'utf8'), /\bfetch\(|https?:|'gh'|node:http/)
})

test('without SF_BUILDINGS only the ordinary city passes, with it only the packed one and its own server core', (t) => {
  const c = checkout(t), selection = c.choose(), plain = c.build('plain'), full = c.put('core.wasm', 'full core'), other = c.put('other.wasm', 'another core')
  const ordinary = `${c.pin} releases/${c.pin}/manifest.json`, rebuilt = c.build('rebuilt', selection), { release } = rebuilt.pointer
  leaveInRepo(c, c.pack(selection))
  for (const folder of [plain.out, c.assembled('dist-world', plain.out), join(plain.out, 'landing')]) assert.equal(c.tool('check', folder).said, ordinary)
  c.refused(c.tool('check', plain.out, full), /names no server core/)
  c.refused(c.tool('check', rebuilt.out), /nothing may ship yet/)
  c.refused(c.tool('check', join(rebuilt.out, 'landing')), /nothing may ship yet/)
  // Older landings point to the original survey even though only the rebuilt manifest is present.
  c.put('stale/current.json', JSON.stringify(plain.pointer))
  c.refused(c.tool('check', join(c.dir, 'stale')), /lacks the manifest/)
  // A trial that marks nothing: other rules behind the same survey, in the build and in its landing.
  const houses = c.build('houses', null, { rules: Buffer.concat([placeRulesBin({}), Buffer.from('HSE1')]) })
  for (const folder of [houses.out, join(houses.out, 'landing')]) c.refused(c.tool('check', folder), /other building rules/)

  const check = (folder, ...cores) => c.opted('check', folder, ...cores), offer = (name, core) => c.put(name, JSON.stringify({ version: 1, serverCoreSha256: core }))
  const answer = `${release} releases/${release}/manifest.json ${sha('full core')}`
  assert.equal(check(rebuilt.out).said, answer)
  assert.equal(check(rebuilt.out, full, offer('a.json', sha('full core'))).said, answer)
  for (const wrong of [other, offer('b.json', sha('another core')), offer('c.json')]) c.refused(check(rebuilt.out, full, wrong), /servers with it refuse this city/)
  c.refused(check(plain.out), /original buildings/)
  c.refused(c.run({ ...c.SF_BUILDINGS, CI: 'true' }, 'services/deploy/buildings.mjs', 'check', rebuilt.out), /CI builds only the ordinary city/)
  // A mixed build: other rules in front of the same sections, or without one of them.
  c.refused(check(c.build('mixed', selection, { rules: Buffer.concat([placeRulesBin({}), Buffer.from('HSE1'), towers, plans]) }).out), /other building rules/)
  c.refused(check(c.build('half', selection, { rules: Buffer.concat([placeRulesBin({}), towers]) }).out), /other building rules/)
  // Files changed after the build, and a manifest that lists another survey's.
  const far = join(rebuilt.out, 'sf/releases', release, 'far/0/0_0.far'), kerbs = join(rebuilt.out, 'sf/releases', release, 'bay/kerbs.bin')
  writeFileSync(far, old); c.refused(check(rebuilt.out), /another far\/0\/0_0\.far/); writeFileSync(far, raised)
  writeFileSync(kerbs, 'another'); c.refused(check(rebuilt.out), /another bay\/kerbs\.bin/); writeFileSync(kerbs, 'its kerbs.bin')
  const manifest = json(join(rebuilt.out, 'sf', rebuilt.pointer.manifest)), changed = JSON.stringify({ ...manifest, names: { '1_1': {} } }) + '\n'
  c.put(`rebuilt/sf/releases/${sha(changed)}/manifest.json`, changed)
  c.put('rebuilt/sf/current.json', JSON.stringify({ ...rebuilt.pointer, release: sha(changed), manifest: `releases/${sha(changed)}/manifest.json` }))
  c.refused(check(rebuilt.out), /in more than the packed buildings/)
})

test('a generated city passes with the very buildings its release names, near and on the landing', (t) => {
  const all = Buffer.from('HSE1 a house for every building'), few = Buffer.from('HSE1 one house'), c = checkout(t, all), place = Buffer.from(placeRulesBin({}))
  const check = (folder) => c.tool('check', folder), other = /other building rules/
  const { out } = c.build('city', null, { seen: few }), world = c.assembled('dist-world', out)
  for (const folder of [out, world, join(out, 'landing')]) assert.equal(check(folder).why, '')
  // Beside its tiles are the ones its release names, whole.
  const near = join(world, 'releases', c.pin, 'houses/city.hse')
  writeFileSync(near, 'HSE1 a house for other building'); c.refused(check(world), /lacks the generated buildings/)
  rmSync(near); c.refused(check(world), /lacks the generated buildings/)
  writeFileSync(`${near}.br`, brotliCompressSync(all)); assert.equal(check(world).why, '')
  // A trial, whatever its file is called: its rules hold houses themselves.
  for (const [name, rules] of [['others', Buffer.concat([place, Buffer.from('HSE1 a house for other building')])], ['twice', Buffer.concat([place, all])]]) c.refused(check(c.build(name, null, { rules, seen: few }).out), other)
  c.refused(check(c.build('trial', null, { seen: few, mark: { trial: 1 } }).out), other)
  // A landing is of this release, says which few it has and of which buildings, and has them.
  c.refused(check(join(c.build('old-view', null, { seen: few, view: { release: 'a'.repeat(64) } }).out, 'landing')), /names another city/)
  c.refused(check(join(c.build('trial-view', null, { seen: few, view: { trial: 1 } }).out, 'landing')), other)
  c.refused(check(join(c.build('unsaid').out, 'landing')), other)
  const view = join(out, 'landing/view-0a.json'), told = json(view)
  for (const wrong of [{ sha256: sha('others') }, { of: sha('others') }]) {
    writeFileSync(view, JSON.stringify({ realm: { ...told.realm, bay: { ...told.realm.bay, houses: { ...told.realm.bay.houses, ...wrong } } } }))
    c.refused(check(join(out, 'landing')), other)
  }
})

test('a rehearsal rejects a stale first view and changed files in its landing', (t) => {
  const c = checkout(t), selection = c.choose(), { out, pointer } = c.build('city', selection)
  c.pack(selection)
  const check = () => c.opted('check', out)
  assert.equal(check().why, '')
  function change(name, bytes, message) {
    const path = join(out, 'landing', name), before = readFileSync(path)
    writeFileSync(path, bytes)
    c.refused(check(), message)
    writeFileSync(path, before)
  }
  change('current.json', JSON.stringify({ ...pointer, release: c.pin }), /landing pointer/)
  change(pointer.manifest, '{}', /landing manifest/)
  change(pointer.manifest + '.br', brotliCompressSync('{}'), /landing manifest/)
  change('view-0a.json', JSON.stringify({ realm: { pinned: { ...pointer, release: c.pin } } }), /landing view/)
  change(`bay/rules-${pointer.rulesSha256}.bin.br`, brotliCompressSync('old rules'), /landing.*rules-/)
  change('bay/marks.bin.br', brotliCompressSync('old marks'), /landing.*marks/)
  c.put('city/landing/bay/marks.bin', 'stale plain file')
  c.refused(check(), /landing.*marks/)
})

test('the installed landmarks must still match the rehearsal checkout', (t) => {
  const c = checkout(t), selection = c.choose(), { out } = c.build('city', selection)
  c.pack(selection)
  c.put('checkout/engine/sf/landmarks/landmarks.bin', 'new landmarks')
  c.refused(c.opted('check', out), /landmarks.bin.*checkout/)
})

test('the deploy job covers the engine files used to check cities', () => {
  const workflow = readFileSync(join(repo, '.github/workflows/check.yml'), 'utf8')
  const filter = workflow.match(/emit deploy "\$\(match '([^']+)'/)
  assert.ok(filter, 'missing deploy job path filter')
  const paths = new Set(['engine/sf/build.mjs', 'engine/sf/landing.mjs', 'engine/sf/heroes.json', 'engine/sf/landmarks/landmarks.bin.br'])
  for (const name of ['buildings.mjs', 'buildings.test.mjs']) {
    const text = readFileSync(join(here, name), 'utf8')
    for (const [, file] of text.matchAll(/(?:from |import\()'\.\.\/\.\.\/(engine\/[^']+)'/g)) paths.add(file)
  }
  for (const file of paths) assert.match(file, new RegExp(filter[1]))
})

test('nothing rebuilt is assembled for a host: not the world, nor the landing of a site alone', (t) => {
  const c = checkout(t), selection = c.choose(), plain = c.build('plain'), rebuilt = c.build('rebuilt', selection)
  for (const path of ['index.html', 'blog/vendor/shell.json']) c.put(`site/${path}`, '{}')
  c.pack(selection)
  const assemble = (env, { out }, ...more) => c.run(env, 'services/deploy/assemble.mjs', '--realm', out, '--site', join(c.dir, 'site'), ...more), stopped = /has rebuilt buildings, which nothing may ship yet/
  for (const env of [{}, c.SF_BUILDINGS]) for (const more of [[], ['--world-only'], ['--site-only'], ['--dev']]) c.refused(assemble(env, rebuilt, ...more), stopped)
  assert.doesNotMatch(assemble({}, plain, '--site-only').why, stopped)
  // A cached landing alone is what a site deploy has.
  rmSync(join(rebuilt.out, 'sf'), { recursive: true })
  c.refused(assemble({}, rebuilt, '--site-only'), stopped)
  assert.deepEqual(readdirSync(c.deploy).filter((name) => name.startsWith('dist')), [])
})

test('publish.sh uploads the ordinary city and no other, in the world or behind the site', (t) => {
  const c = checkout(t), log = join(c.dir, 'log'), bin = join(c.dir, 'bin'), selection = c.choose()
  for (const name of ['migrate.mjs', 'blog-db.mjs', 'landing-check.mjs']) writeFileSync(join(c.deploy, name), '')
  // No network and no Cloudflare: each command only says what it was asked, and every address answers 200.
  const stub = (name, body) => { c.put(`bin/${name}`, `#!/bin/bash\necho "${name} $*" >> "${log}"\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  stub('npx', 'echo "(100%) commit"'); stub('flock', 'shift; "$@"'); stub('sleep', '')
  stub('curl', 'while (( $# )); do case $1 in -o) o=$2 ;; -D) : > "$2" ;; esac; shift; done; [[ $o == /dev/null ]] || cp dist-world-dev/current.json "$o"; echo 200')
  const publish = (target, env = {}) => {
    rmSync(log, { force: true })
    const r = spawnSync('bash', ['publish.sh', target], { cwd: c.deploy, encoding: 'utf8', env: { ...c.env, CI: 'true', GITHUB_ACTIONS: 'true', ...env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'x', GITHUB_SHA: 'commit', GITHUB_STEP_SUMMARY: join(c.dir, 'summary') } })
    return { ok: r.status === 0, said: r.stdout + r.stderr, log: existsSync(log) ? readFileSync(log, 'utf8') : '' }
  }
  const plain = c.build('plain'), rebuilt = c.build('rebuilt', selection)
  const place = ({ out }) => {
    for (const name of ['dist', 'dist-world-dev']) rmSync(join(c.deploy, name), { recursive: true, force: true })
    c.assembled('dist-world-dev', out); cpSync(join(out, 'landing'), join(c.deploy, 'dist'), { recursive: true })
    c.put('checkout/services/deploy/dist/index.html', '<html data-view="/view-0a.json"></html>')
  }
  leaveInRepo(c, c.pack(selection))
  place(plain)
  const world = publish('dev').log
  assert.ok(world.includes('npx cf deploy') && world.includes(`https://dev.voxels.world/releases/${c.pin}/manifest.json`))
  assert.ok(publish('site').log.includes('npx cf deploy'))
  const never = (target, why, env) => { const r = publish(target, env); assert.equal(r.ok, false); assert.match(r.said, why); assert.doesNotMatch(r.log, /cf deploy/, 'stopped before the upload') }
  for (const target of ['dev', 'site', 'production']) never(target, /SF_BUILDINGS is set/, c.SF_BUILDINGS)
  place(rebuilt)
  never('dev', /nothing may ship yet/); never('site', /nothing may ship yet/)
})

test('no workflow and no ./world can opt in', () => {
  for (const name of readdirSync(join(repo, '.github/workflows'))) assert.doesNotMatch(readFileSync(join(repo, '.github/workflows', name), 'utf8'), /SF_BUILDINGS|sf-buildings|--buildings/, name)
  assert.match(readFileSync(join(repo, 'scripts/world.mjs'), 'utf8'), /^delete inputs\.SF_BUILDINGS$/m)
  // A build without it never even loads the rehearsal, so its caches need no key for it.
  assert.doesNotMatch(readFileSync(join(repo, 'engine/sf/build.mjs'), 'utf8'), /^import .*deploy\/buildings/m)
})
