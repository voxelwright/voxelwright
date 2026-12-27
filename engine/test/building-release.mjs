// Bind optional geometry to world identity. No city assets needed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bindBuildings, buildingRules, checkBuildingIdentity, shippedCore } from '../sf/building-release.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const original = '{"version":1,"frame":"10n4250","levels":[]}'
const source = sha(original)
const wasm = join(import.meta.dirname, '../page/core.wasm')
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-buildings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Native writers' output for one 20 m synthetic outline (bay/tests/towers.rs): a podium and shaft, a crown of one sloped
// and one level plane, and a floor plan.
const native = {
  towers: Buffer.from('VFdSMQEAAADIQAYyAEQGgIwABAACABgAAMgIAADICMgAACjIAP8AWAAABAUCLQAtAJsALQCbAJsALQCbAA==', 'base64'),
  crowns: Buffer.from('Q1JOMQEAAADIQAYyAEQGgIwABAABAAEAKgAqAAIBAAEAABgAAMgIAADICMgAACjIAPQBAPwAAFgCAAAAAAAAAAEAAgAUAAAAFAAqAA==', 'base64'),
  plans: Buffer.from('QlBMMQEAAADIQAYyAEQGgHOVbdjtTCCEjAAFAg==', 'base64'),
}

test('accept the native writer output only for its own source, digest and core', t => {
  const dir = scratch(t)
  const { towers, plans } = native
  const file = join(dir, 'selection.json')
  const put = bytes => {
    writeFileSync(join(dir, 'towers.bin'), bytes)
    writeFileSync(file, JSON.stringify({ version: 1, source, towers: { file: 'towers.bin', sha256: sha(bytes) } }))
  }
  const rules = placeRulesBin()
  const read = () => buildingRules(file, source, rules, wasm)
  put(towers)
  assert.deepEqual(read(), Buffer.concat([rules, towers]))
  // A single building may have both sections, and either can ship independently.
  const both = JSON.parse(readFileSync(file, 'utf8'))
  both.plans = { file: 'plans.bin', sha256: sha(plans) }
  writeFileSync(join(dir, 'plans.bin'), plans)
  writeFileSync(file, JSON.stringify(both))
  assert.deepEqual(read(), Buffer.concat([rules, towers, plans]))
  delete both.towers
  writeFileSync(file, JSON.stringify(both))
  assert.deepEqual(read(), Buffer.concat([rules, plans]))
  writeFileSync(join(dir, 'plans.bin'), Buffer.concat([plans, plans]))
  assert.throws(read, /changed since selection/)
  both.plans.sha256 = sha(Buffer.concat([plans, plans]))
  writeFileSync(file, JSON.stringify(both))
  assert.throws(read, /core refused/)
  put(towers)
  assert.throws(() => buildingRules(file, sha('other'), rules, wasm), /another survey/)
  writeFileSync(join(dir, 'towers.bin'), 'replacement')
  assert.throws(read, /changed since selection/)
  put(Buffer.from('TWR1\0\0\0\0'))
  assert.throws(read, /nonempty/)
  put(towers.subarray(0, -1))
  assert.throws(read, /core refused/)
  put(Buffer.concat([towers, towers]))
  assert.throws(read, /core refused/)
})

test('a crown takes its place between the towers and the plans, and only one of the two shapes a building', t => {
  const dir = scratch(t), file = join(dir, 'selection.json'), rules = placeRulesBin()
  const read = (parts, edit = () => {}) => {
    const plan = { version: 1, source }
    // Named in another order than they are joined in.
    for (const [name, bytes] of Object.entries(parts).reverse()) {
      writeFileSync(join(dir, name), bytes)
      plan[name] = { file: name, sha256: sha(bytes) }
    }
    edit(plan)
    writeFileSync(file, JSON.stringify(plan))
    return buildingRules(file, source, rules, wasm)
  }
  const { towers, crowns, plans } = native
  assert.deepEqual(read({ crowns }), Buffer.concat([rules, crowns]))
  assert.deepEqual(read({ crowns, plans }), Buffer.concat([rules, crowns, plans]))
  // The same tower 100 m east: its corners count from its key.
  const east = Buffer.from(towers)
  east.writeBigUInt64LE(east.readBigUInt64LE(8) + (1000n << 43n), 8)
  assert.deepEqual(read({ towers: east, crowns, plans }), Buffer.concat([rules, east, crowns, plans]))
  assert.throws(() => read({ towers, crowns }), /core refused/, 'one building with tiers and a crown')
  assert.throws(() => read({ crowns: towers }), /nonempty CRN1/)
  assert.throws(() => read({ towers: crowns }), /nonempty TWR1/)
  assert.throws(() => read({ crowns: Buffer.from('CRN1\0\0\0\0') }), /nonempty CRN1/)
  assert.throws(() => read({ crowns: crowns.subarray(0, -1) }), /core refused/)
  assert.throws(() => read({ crowns: Buffer.concat([crowns, crowns]) }), /core refused/)
  assert.throws(() => read({ crowns }, plan => { plan.crowns.sha256 = sha('older crowns') }), /crowns changed since selection/)
  assert.throws(() => read({ crowns }, plan => { plan.crowns = null }), /missing crowns file/)
  // A name this builder does not know is refused, not left out.
  assert.throws(() => read({ towers }, plan => { plan.crown = { file: 'crowns', sha256: sha(crowns) } }), /unknown part of a building selection: crown/)
})

for (const link of [linkSync, symlinkSync]) test(`derive a distinct, reproducible release without writing through ${link.name}`, t => {
  const dir = scratch(t)
  const old = join(dir, 'source')
  writeFileSync(old, original)
  writeFileSync(old + '.br', 'compressed')
  const bind = (suffix, rules, core = 'core') => {
    const sf = join(dir, suffix)
    const folder = join(sf, 'releases', source)
    mkdirSync(folder, { recursive: true })
    link(old, join(folder, 'manifest.json'))
    link(old + '.br', join(folder, 'manifest.json.br'))
    writeFileSync(join(folder, 'tile'), 'unchanged')
    const pointer = { release: source, manifest: `releases/${source}/manifest.json` }
    const manifest = JSON.parse(original)
    bindBuildings(sf, pointer, manifest, sha(rules), sha(core))
    assert.notEqual(pointer.release, source)
    const file = join(sf, pointer.manifest)
    const bytes = readFileSync(file)
    assert.ok(checkBuildingIdentity(pointer, bytes, rules, source))
    assert.equal(checkBuildingIdentity({}, original, null, source), false)
    assert.throws(() => checkBuildingIdentity(pointer, bytes, rules, sha('other survey')), /pinned survey/)
    assert.throws(() => checkBuildingIdentity(pointer, bytes, Buffer.from('stale'), source), /pinned survey/)
    assert.throws(() => checkBuildingIdentity(pointer, bytes, null, source), /pinned survey/)
    assert.throws(() => checkBuildingIdentity(pointer, bytes + ' ', rules, source), /pinned survey/)
    assert.throws(() => checkBuildingIdentity({ ...pointer, buildings: undefined }, bytes, rules, source), /pinned survey/)
    assert.equal(sha(readFileSync(file)), pointer.release)
    assert.deepEqual(JSON.parse(readFileSync(file)), manifest)
    assert.deepEqual(manifest.buildings, { version: 1, source, rulesSha256: sha(rules), coreSha256: sha(core) })
    assert.equal(pointer.buildings, 1)
    assert.equal(pointer.rulesSha256, sha(rules))
    assert.equal(existsSync(file + '.br'), false)
    assert.equal(readFileSync(old, 'utf8'), original)
    assert.equal(readFileSync(old + '.br', 'utf8'), 'compressed')
    assert.notEqual(statSync(old).ino, statSync(file).ino)
    assert.equal(readFileSync(join(sf, 'releases', pointer.release, 'tile'), 'utf8'), 'unchanged')
    // One staged before the core was pinned is no candidate for the gameplay checks, even with a digest of its own.
    const { coreSha256, ...before } = manifest.buildings, old1 = JSON.stringify({ ...manifest, buildings: before })
    assert.throws(() => checkBuildingIdentity({ ...pointer, release: sha(old1), manifest: `releases/${sha(old1)}/manifest.json` }, old1, rules, source), /core/)
    assert.throws(() => bindBuildings(sf, pointer, manifest, sha(rules), sha(core)), /source manifest/)
    return pointer.release
  }
  assert.equal(bind('a', 'set'), bind('b', 'set'))
  assert.notEqual(bind('c', 'set'), bind('d', 'another plan'))
  // Only the core is new: the same survey, rules and tiles are another release, and so another save key.
  const [now, next] = [bind('e', 'set'), bind('f', 'set', 'another core')]
  assert.equal(now, bind('g', 'set')); assert.notEqual(now, next)
})

test('no core, no release: nothing of the build is touched', t => {
  const sf = scratch(t), folder = join(sf, 'releases', source)
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'manifest.json'), original)
  const pointer = { release: source, manifest: `releases/${source}/manifest.json` }, manifest = JSON.parse(original)
  for (const core of [undefined, null, '', sha('core').slice(1)]) assert.throws(() => bindBuildings(sf, pointer, manifest, sha('set'), core), /source manifest/)
  assert.equal(readFileSync(join(folder, 'manifest.json'), 'utf8'), original)
  assert.deepEqual([pointer.release, manifest], [source, JSON.parse(original)])
})

test('the core pinned is the file the pages load, not another the checkout has', t => {
  const dir = scratch(t), shipped = join(dir, 'core-1.wasm')
  writeFileSync(shipped, 'browser core')
  assert.equal(shippedCore(shipped, Buffer.from('browser core')), sha('browser core'))
  assert.throws(() => shippedCore(shipped, Buffer.from('full core')), /not the core this build chose/)
  // The build hands it the page's own address of the core and the bytes it chose, never the full core it set aside.
  const build = readFileSync(join(import.meta.dirname, '../sf/build.mjs'), 'utf8')
  assert.match(build, /bindBuildings\([^\n]*shippedCore\(join\(out, 'sf', coreAssetHref\), coreWasmBytes\)/)
})

// ── The build itself, on a made-up survey ────────────────────────────────
// `sf/build.mjs` puts the browser core in the page's place while it copies the page and then puts the full one back.
// It is run whole in a folder of links to this engine, whose cores are its own, as far as the street graphs it has none
// of: by then every tile is checked and the release bound.
const TOWERS = Buffer.from('VFdSMQEAAADIQAYyAEQGgIwABAACABgAAMgIAADICMgAACjIAP8AWAAABAUCLQAtAJsALQCbAJsALQCbAA==', 'base64')
/** One flat tile with the building the tower was measured on, or with none. */
function surveyTile(built) {
  const out = [], i32 = (...v) => out.push(Buffer.from(new Int32Array(v).buffer)), i16 = (v, n) => out.push(Buffer.from(new Int16Array(n).fill(v).buffer))
  i32(0x31594142, 0, 0, 2500, 50, 51, 0, 0, 20, 126, 0, 0, built ? 1 : 0, built ? 4 : 0, 0, 0)
  i16(140, 51 * 51); i16(-32768, 126 * 126); out.push(Buffer.alloc(2 * 126 * 126))
  if (built) { i32(0, 4, 776, 776, 30 | (26 << 8) | (1 << 16), 140); i32(200, 200, 3, 400, 200, 1, 400, 400, 1, 200, 400, 5) }
  return Buffer.concat(out)
}
/** The same core as a browser build leaves it: the tile check is not among its exports, and its bytes are others. */
function slimmed(full) {
  const slim = Buffer.from(full), names = bytes => WebAssembly.Module.exports(new WebAssembly.Module(bytes)).map(({ name }) => name)
  assert.ok(names(full).includes('bay_check_buildings'), 'page/core.wasm is not the full core: npm run core')
  slim.write('bay_gone_', full.indexOf('bay_check_buildings'), 'latin1')
  assert.ok(!names(slim).includes('bay_check_buildings'))
  return slim
}
/** A build with these cores in the page's folder (null: none there), and what it leaves. */
function build(t, { full, slim, built = true, flags = ['--browser-core'], roofs = 'towers' }) {
  const dir = scratch(t), here = join(import.meta.dirname, '..'), repo = join(dir, 'repo'), engine = join(repo, 'engine'), page = join(engine, 'page')
  mkdirSync(page, { recursive: true })
  for (const [from, to] of [[join(here, '..'), repo], [here, engine], [join(here, 'page'), page]]) for (const name of readdirSync(from)) {
    if (name !== '.git' && !/^\.?core.*(wasm|lock|bak)$/.test(name) && !existsSync(join(to, name))) symlinkSync(join(from, name), join(to, name))
  }
  if (full) writeFileSync(join(page, 'core.wasm'), full)
  if (slim) writeFileSync(join(page, 'core.browser.wasm'), slim)
  // The bundler goes by a link's target unless told not to, and would then find this checkout's page, not the folder's.
  const packages = join(engine, 'node_modules'), bundler = join(packages, 'esbuild')
  rmSync(packages); mkdirSync(bundler, { recursive: true })
  for (const name of readdirSync(join(here, 'node_modules'))) if (name !== 'esbuild') symlinkSync(join(here, 'node_modules', name), join(packages, name))
  writeFileSync(join(bundler, 'package.json'), '{"type":"module","exports":"./index.js"}')
  writeFileSync(join(bundler, 'index.js'), `import * as own from ${JSON.stringify(import.meta.resolve('esbuild'))}\nexport * from ${JSON.stringify(import.meta.resolve('esbuild'))}\nexport const build = o => own.build({ ...o, preserveSymlinks: true })\n`)
  const before = readdirSync(page).sort()
  const tile = surveyTile(built), path = 'tiles/0/0_0.bay', staged = join(dir, 'staged')
  const survey = JSON.stringify({ version: 1, frame: '10n4250', names: {}, credits: [], levels: [{ level: 0, size: 2500, gstep: 10, sea: [], tiles: { '0_0': { path, bytes: tile.length, sha256: sha(tile) } } }] })
  const id = sha(survey), release = join(staged, 'releases', id)
  mkdirSync(join(release, 'tiles', '0'), { recursive: true })
  writeFileSync(join(release, path), tile); writeFileSync(join(release, 'manifest.json'), survey)
  writeFileSync(join(staged, 'current.json'), JSON.stringify({ version: 1, release: id, manifest: `releases/${id}/manifest.json` }))
  const section = { towers: TOWERS, crowns: native.crowns }[roofs]
  writeFileSync(join(dir, 'roofs.bin'), section)
  writeFileSync(join(dir, 'selection.json'), JSON.stringify({ version: 1, source: id, [roofs]: { file: 'roofs.bin', sha256: sha(section) } }))
  const out = join(dir, 'out')
  const ran = spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', join(engine, 'sf/build.mjs'), '--fast', ...flags, '--staged', staged, '--buildings', join(dir, 'selection.json'), '--out', out],
    { cwd: engine, encoding: 'utf8', env: { ...process.env, HOME: dir, CI: '1' }, timeout: 100_000 })
  const core = join(page, 'core.wasm'), releases = join(out, 'sf', 'releases'), assets = join(out, 'assets')
  assert.deepEqual(readdirSync(page).sort(), before, 'the build left something in page/')
  return {
    status: ran.status, said: ran.stdout + ran.stderr, core: existsSync(core) ? readFileSync(core) : null,
    shipped: (existsSync(assets) ? readdirSync(assets) : []).filter(name => /^core-.*\.wasm$/.test(name)).map(name => sha(readFileSync(join(assets, name)))),
    bound: (existsSync(releases) ? readdirSync(releases) : []).filter(name => name !== id).map(name => JSON.parse(readFileSync(join(releases, name, 'manifest.json'))).buildings),
  }
}

test('a build with the browser core checks its tiles with the full one and pins the browser one', t => {
  // The pair a CI job has built, else this checkout's core and the same without the check.
  const full = readFileSync(wasm), prebuilt = join(import.meta.dirname, '../page/core.browser.wasm'), slim = existsSync(prebuilt) ? readFileSync(prebuilt) : slimmed(full)
  const b = build(t, { full, slim })
  assert.match(b.said, /no street graphs/, b.said)
  assert.equal(b.bound.length, 1)
  assert.equal(b.bound[0].coreSha256, sha(slim)); assert.notEqual(sha(slim), sha(full))
  assert.deepEqual(b.shipped, [sha(slim)]); assert.equal(sha(b.core), sha(full), 'the full core is back in its place')
  // The full core did look: a survey without the building is refused.
  const none = build(t, { full, slim, built: false })
  assert.equal(none.status, 1); assert.match(none.said, /selected buildings missing from survey: 1/); assert.deepEqual(none.bound, [])
})

test('a browser build holds a sloped crown to the same check and the same pin', t => {
  const full = readFileSync(wasm), slim = slimmed(full), b = build(t, { full, slim, roofs: 'crowns' })
  assert.match(b.said, /no street graphs/, b.said)
  assert.deepEqual(b.bound.map(is => is.coreSha256), [sha(slim)]); assert.deepEqual(b.shipped, [sha(slim)]); assert.equal(sha(b.core), sha(full))
  const none = build(t, { full, slim, built: false, roofs: 'crowns' })
  assert.equal(none.status, 1); assert.match(none.said, /selected buildings missing from survey: 1/); assert.deepEqual(none.bound, [])
})

test('a build that ships the full core checks with it and pins it', t => {
  const full = readFileSync(wasm), b = build(t, { full, flags: ['--full-core'] })
  assert.match(b.said, /no street graphs/, b.said)
  assert.deepEqual(b.bound.map(is => is.coreSha256), [sha(full)]); assert.deepEqual(b.shipped, [sha(full)]); assert.equal(sha(b.core), sha(full))
})

test('a building build with no full core says so and leaves the page folder as it was', t => {
  const full = readFileSync(wasm), slim = slimmed(full)
  for (const [what, cores] of [['no core at all', { full: null, slim }], ['a browser core in its place', { full: slim, slim }], ['a browser core in its place, shipped', { full: slim, flags: ['--full-core'] }]]) {
    const b = build(t, cores)
    assert.equal(b.status, 1, what); assert.match(b.said, /--buildings needs the full core .*npm run core/, `${what}: ${b.said}`)
    assert.deepEqual(b.bound, [], what); assert.equal(b.core && sha(b.core), cores.full && sha(slim), what)
  }
})
