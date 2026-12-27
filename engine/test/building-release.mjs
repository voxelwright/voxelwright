// Bind optional geometry to world identity. No city assets needed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bindBuildings, buildingRules, checkBuildingIdentity } from '../sf/building-release.mjs'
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
  const bind = (suffix, rules) => {
    const sf = join(dir, suffix)
    const folder = join(sf, 'releases', source)
    mkdirSync(folder, { recursive: true })
    link(old, join(folder, 'manifest.json'))
    link(old + '.br', join(folder, 'manifest.json.br'))
    writeFileSync(join(folder, 'tile'), 'unchanged')
    const pointer = { release: source, manifest: `releases/${source}/manifest.json` }
    const manifest = JSON.parse(original)
    bindBuildings(sf, pointer, manifest, sha(rules))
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
    assert.deepEqual(manifest.buildings, { version: 1, source, rulesSha256: sha(rules) })
    assert.equal(pointer.buildings, 1)
    assert.equal(pointer.rulesSha256, sha(rules))
    assert.equal(existsSync(file + '.br'), false)
    assert.equal(readFileSync(old, 'utf8'), original)
    assert.equal(readFileSync(old + '.br', 'utf8'), 'compressed')
    assert.notEqual(statSync(old).ino, statSync(file).ino)
    assert.equal(readFileSync(join(sf, 'releases', pointer.release, 'tile'), 'utf8'), 'unchanged')
    assert.throws(() => bindBuildings(sf, pointer, manifest, sha(rules)), /source manifest/)
    return pointer.release
  }
  assert.equal(bind('a', 'set'), bind('b', 'set'))
  assert.notEqual(bind('c', 'set'), bind('d', 'another plan'))
})
