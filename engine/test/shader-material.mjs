import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compileShader, packParams } from '../shader/index.ts'
import { materialLibrary } from '../shader/material.ts'

const example = id => readFileSync(new URL(`../shader/examples/${id}.vxshader`, import.meta.url), 'utf8')
const seed = {
  source: example('body-coat'),
  instances: { left: {}, right: {} },
  protectedTargets: [{ kind: 'layer', name: 'paint_tint' }],
  resources: { mask: 'textures/mask.png' },
}
const assets = new Set(Object.values(seed.resources))
function memory() {
  const data = new Map()
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  }
}
const local = (value, param = 'flake_gain') => ({ scope: 'instance', instance: 'left', param, value })
const shared = (name, replacement) => ({ scope: 'shared', target: { kind: 'param', name }, replacement })
const apply = (doc, change) => doc.draft(doc.revision, change).apply()

for (const [id, layer, param, original] of [
  ['body-coat', 'paint_tint', 'flake_gain', '0.75'],
  ['wet-surface', 'wet_absorption', 'sheen_gain', '0.32'],
]) {
  test(`${id} saves two instances, reopens offline and undoes local and shared changes`, async () => {
    const storage = memory()
    const source = example(id).replaceAll('\n', '\r\n')
    const initial = { ...seed, source, protectedTargets: [{ kind: 'layer', name: layer }] }
    const doc = materialLibrary(storage, assets).create(id, initial)
    const defaults = packParams(compileShader(source).ir)
    const draft = doc.draft(doc.revision, local(0.2, param))
    assert.deepEqual(draft.before, initial)
    assert.deepEqual(doc.current, initial)
    assert.deepEqual(draft.after.instances, { left: { [param]: 0.2 }, right: {} })
    draft.after.instances.left[param] = 0.9
    draft.apply()
    assert.deepEqual(packParams(compileShader(doc.current.source).ir, doc.current.instances.right), defaults)
    apply(doc, shared(param, '0.4'))
    await doc.save(doc.revision)
    const reopened = materialLibrary(storage, assets).reopen(id)
    assert.equal(reopened.revision, doc.revision)
    assert.deepEqual(reopened.current, {
      ...initial, source: source.replace(`${param}: unit = ${original}`, `${param}: unit = 0.4`),
      instances: { left: { [param]: 0.2 }, right: {} },
    })
    assert.throws(() => apply(reopened, { scope: 'shared', target: { kind: 'guard', layer }, replacement: 'true' }), /protected/)
    reopened.undo(reopened.revision)
    assert.equal(reopened.current.source, source)
    reopened.undo(reopened.revision)
    assert.deepEqual(reopened.current, initial)
    assert.deepEqual(packParams(compileShader(reopened.current.source).ir), defaults)
    await reopened.save(reopened.revision)
    const copy = materialLibrary(memory(), assets).import('copy', reopened.serialize())
    copy.redo(copy.revision)
    copy.redo(copy.revision)
    assert.deepEqual(copy.current, doc.current)
  })
}

test('stale drafts fail even after undo, and branching drops redo only on apply', () => {
  const doc = materialLibrary(memory(), assets).create('coat', seed)
  const pending = doc.draft(doc.revision, local(0.1))
  apply(doc, local(0.2))
  doc.undo(doc.revision)
  assert.throws(() => pending.apply(), /Stale/)
  const branch = doc.draft(doc.revision, local(0.3))
  branch.apply()
  assert.throws(() => doc.redo(doc.revision), /No material/)
  apply(doc, local(null))
  assert.deepEqual(doc.current, seed)
})

test('reject invalid controls, absent scope and protected targets without touching history', () => {
  const doc = materialLibrary(memory(), assets).create('coat', {
    ...seed, protectedTargets: [{ kind: 'param', name: 'tint_weight' }],
  })
  const before = doc.serialize()
  for (const change of [
    local(NaN), local(Infinity), local(1.1), local(false), local(5, 'flop_power'),
    local([1, 0, -Infinity], 'tint_color'), local([1, 0, 1e50], 'tint_color'),
    local([1, 0], 'tint_color'), local(1, '__proto__'), local(0, 'tint_weight'),
    shared('tint_weight', '0.4'), { ...shared('flake_gain', '0.4'), scope: undefined },
    { ...local(0.5), instance: 'absent' },
  ]) assert.throws(() => apply(doc, change))
  assert.equal(doc.serialize(), before)
})

test('export includes only portable fields and copies mutable inputs', () => {
  const library = materialLibrary(memory(), assets)
  const doc = library.create('coat', { ...seed, transcript: 'private', device: {}, model: {} })
  const color = [1, 0, 0]
  apply(doc, { ...local(color, 'tint_color'), chat: 'private' })
  color[0] = 0
  apply(doc, shared('flake_gain', '0.3'))
  assert.doesNotMatch(doc.serialize(), /private|device|model|wgsl/)
  assert.deepEqual(library.import('other', doc.serialize()).current.instances.left.tint_color, [1, 0, 0])
})

test('bad versions, missing assets, unsafe paths and invalid redo history fail on open', () => {
  const library = materialLibrary(memory(), assets)
  const json = library.create('coat', seed).serialize()
  assert.throws(() => library.reopen('absent'), /Missing material/)
  assert.throws(() => materialLibrary(memory()).import('other', json), /Missing asset/)
  for (const path of ['/a', '../a', 'a/../b', 'a\\b', 'https://example.org', '%2e%2e/a']) {
    assert.throws(() => library.import('other', json.replace('textures/mask.png', () => JSON.stringify(path).slice(1, -1))), /relative/)
  }
  const load = extra => library.import('other', JSON.stringify({ ...JSON.parse(json), ...extra }))
  assert.throws(() => load({ v: 2 }), /version/)
  assert.throws(() => load({ cursor: 1 }), /history/)
  assert.throws(() => load({ changes: [local(3)] }), /outside/)
  assert.throws(() => load({ changes: [{ scope: 'shared', target: seed.protectedTargets[0], replacement: 'x' }] }), /protected/)
})

test('concurrent saves have one winner and the stale tab can fork', async () => {
  const library = materialLibrary(memory(), assets)
  const doc = library.create('coat', seed)
  await doc.save(doc.revision)
  const other = library.reopen('coat')
  apply(doc, local(0.1))
  apply(other, local(0.2))
  const results = await Promise.allSettled([doc.save(doc.revision), other.save(other.revision)])
  const winner = results.findIndex(r => r.status === 'fulfilled')
  assert.ok(winner >= 0)
  assert.match(results[1 - winner].reason.message, /Stale/)
  const tabs = [doc, other]
  const fork = tabs[1 - winner].fork('copy')
  await fork.save(fork.revision)
  assert.deepEqual(library.reopen('copy').current, tabs[1 - winner].current)
  assert.deepEqual(library.reopen('coat').current, tabs[winner].current)
  const duplicate = library.create('coat', seed)
  await assert.rejects(duplicate.save(duplicate.revision), /Stale/)
})

test('interruption at the write boundary leaves the last complete revision and undo intact', async () => {
  const storage = memory()
  const library = materialLibrary(storage, assets)
  const doc = library.create('coat', seed)
  apply(doc, local(0.3))
  await doc.save(doc.revision)
  const previous = doc.serialize()
  const write = storage.setItem
  storage.setItem = () => { throw new Error('interrupted') }
  apply(doc, local(0.5))
  await assert.rejects(doc.save(doc.revision), /interrupted/)
  const recovered = library.reopen('coat')
  assert.equal(recovered.serialize(), previous)
  recovered.undo(recovered.revision)
  assert.deepEqual(recovered.current, seed)
  storage.setItem = write
  await doc.save(doc.revision)
  assert.deepEqual(library.reopen('coat').current, doc.current)
})

test('printed tile requires both declared texture references and reopens without a device', async () => {
  const resources = { ink: 'maps/ink.png', stencil: 'maps/stencil.png' }
  const library = materialLibrary(memory(), new Set(Object.values(resources)))
  const tile = { source: example('printed-tile'), instances: { wall: {} }, protectedTargets: [], resources }
  assert.throws(() => library.create('tile', { ...tile, resources: { ink: resources.ink } }), /Missing.*stencil/)
  const doc = library.create('tile', tile)
  await doc.save(doc.revision)
  assert.deepEqual(library.reopen('tile').current, tile)
})
