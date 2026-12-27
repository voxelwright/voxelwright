// Bind optional geometry to world identity. No city assets needed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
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

test('accept the native writer output only for its own source, digest and core', t => {
  const dir = scratch(t)
  // Native building_rules writer, bay/tests/towers.rs synthetic podium and shaft.
  const towers = Buffer.from('VFdSMQEAAADIQAYyAEQGgIwABAACABgAAMgIAADICMgAACjIAP8AWAAABAUCLQAtAJsALQCbAJsALQCbAA==', 'base64')
  const file = join(dir, 'selection.json')
  const put = bytes => {
    writeFileSync(join(dir, 'towers.bin'), bytes)
    writeFileSync(file, JSON.stringify({ version: 1, source, towers: { file: 'towers.bin', sha256: sha(bytes) } }))
  }
  const rules = placeRulesBin()
  const read = () => buildingRules(file, source, rules, wasm)
  put(towers)
  assert.deepEqual(read(), Buffer.concat([rules, towers]))
  // Native writer for the very same synthetic outline. A single building may
  // have both sections, and either can ship independently.
  const plans = Buffer.from('QlBMMQEAAADIQAYyAEQGgHOVbdjtTCCEjAAFAg==', 'base64')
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
