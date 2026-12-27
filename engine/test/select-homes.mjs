// #2580. Exercise the offline residential trial on real WRL1 + HSE1 bytes and a synthetic city.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { encodeHouses, give, openCore } from '../sf/houses.mjs'
import { placeRulesBin, rulesFile } from '../sf/place-rules.mjs'
import { onHouseLot } from '../page/whole-houses.ts'
import { privateOutput, selectHomes } from '../sf/select-homes.mjs'

const dist = mkdtempSync(join(tmpdir(), 'sf-homes-'))
after(() => rmSync(dist, { recursive: true, force: true }))
for (const name of ['sf', 'bay']) mkdirSync(join(dist, name))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const save = (name, bytes) => writeFileSync(join(dist, name), bytes)
const rules = placeRulesBin(), release = sha('test-release')
const wasm = new URL('../page/core.wasm', import.meta.url)
const ground = Object.fromEntries(['front', 'left', 'right', 'back'].map(k => [k, Array(9).fill(0)]))
function wing(x, dx = 0) {
  const r = { replaces: [x, 0, x + 200, 160], corner: [x + dx, 0], toward: [x + dx + 80, 0], depth: 140,
    foot: 400, ground, style: 'Edwardian', trade: 'stoop', streets: ['front'], floors: 2, eave2dm: 55, seed: 7, ornament: dx ? 64 : 0 }
  const id = encodeHouses([r]).readBigUInt64LE(8).toString(16).padStart(16, '0')
  return { ...r, id: dx ? id + '_w1' : id }
}
function trial(records, shops = [], change = () => {}) {
  const sources = records.filter(r => !r.id.includes('_w')).map(r => ({
    id: r.id, bounds: r.replaces, special: false, saturated: false, parcel: { status: 'single' },
    facts: { use: 'flats', place_categories: [], registered_naics: [] },
  }))
  const input = JSON.stringify(records), places = JSON.stringify({ shops })
  const pointer = { release, rulesSha256: sha(rules), offline: { objects: [{ path: 'bay/places.json', sha256: sha(places) }] } }
  const census = { release, splits: { street: { buildings: sources } } }
  const counts = { fitted: sources.length, wing_records: records.length, holdout_fitted: 0, holdout_photo_hits: 0 }
  const summary = { release, splits: ['street'], out_sha256: sha(input), counts, shopfront_trades: ['44', '722'] }
  save('bay/' + rulesFile(pointer), rules)
  save('bay/places.json', places)
  save('records.json', input)
  change({ pointer, sources, census, summary, counts })
  save('sf/current.json', JSON.stringify(pointer))
  save('census.json', JSON.stringify(census))
  summary.census_sha256 ??= sha(JSON.stringify(census))
  return selectHomes({ dist, manifest: join(dist, 'census.json'), summary, file: join(dist, 'records.json'), wasm })
}

test('one point on a secondary wing holds the entire source and every other site claiming it', () => {
  const records = [wing(0), wing(0, 120), wing(205), wing(600), wing(600, 120)]
  const result = trial(records, [{ x: 20.1, z: 5 }])
  assert.deepEqual(result.homes, records.slice(3))
  assert.deepEqual(result.held.map(h => h.reasons), [['survey', 'directory'], ['survey', 'directory']])
  assert.deepEqual(result.section, encodeHouses(records.slice(3)))
  const core = openCore(wasm)
  give(core, Buffer.concat([rules, result.section]), core.world_rules_load, 'homes')
  assert.equal(onHouseLot(core)(201, 50), false)
  assert.equal(onHouseLot(core)(720, 50), true)
})

test('keep an original listing even when the proposed rectangle ends before it', () => {
  const result = trial([wing(0), wing(600)], [{ x: 20.1, z: 10 }])
  assert.deepEqual(result.homes, [wing(600)])
  assert.deepEqual(result.held[0].reasons, ['survey'])
})

test('unsupported trade, side, shop stair and bay on any wing hold the whole site', () => {
  const fields = [{ trade: 'grocery' }, { trade: 3 }, { side_ground: 4 }, { sideGround: 'shop' },
    { groundPattern: 'shop_stair' }, { shopBays: 2 }, { ornament: 64 | 8 }, { ornament2: 2 }, { ornament2: 4 }]
  const rows = fields.flatMap((extra, i) => [wing(i * 300), { ...wing(i * 300, 120), ...extra }])
  const result = trial([...rows, wing(3000)])
  assert.deepEqual(result.homes, [wing(3000)])
  assert.deepEqual(result.held.map(h => h.reasons), fields.map(() => ['retail']))
})

test('a provisional civic garage, unknown use and a garage without a home earn no home credit', () => {
  const rows = [wing(0), wing(300), { ...wing(600), floors: 0, trade: 'garages' }, wing(900), wing(1200)]
  const result = trial(rows, [], ({ sources }) => {
    sources[0].facts.use = 'civic'
    delete sources[1].facts.use
    sources[3].special = true
    sources[4].facts.use = 'apartments'
  })
  assert.deepEqual(result.homes, [wing(1200)])
  assert.deepEqual(result.held.map(h => h.reasons), [['use'], ['use'], ['height'], ['protected']])
})

test('refuse stale inputs and unevaluated protections before producing a trial', () => {
  const rows = [wing(0)]
  assert.throws(() => trial(rows, [], t => { t.census.release = sha('other') }), /release/)
  assert.throws(() => trial(rows, [], t => { t.summary.census_sha256 = sha('another census') }), /digest/)
  assert.throws(() => trial(rows, [], t => { t.pointer.offline.objects[0].sha256 = sha('stale') }), /places/)
  assert.throws(() => trial(rows, [], () => save('records.json', '[]')), /digest/)
  assert.throws(() => trial(rows, [], t => { t.counts.holdout_fitted = 1 }), /holdout/)
  assert.throws(() => trial(rows, [{ x: '1', z: 0 }]), /coordinate/)
  assert.throws(() => trial(rows, [], t => { t.sources[0].bounds = [1, 0, 200, 160] }), /bounds/)
})

test('reject duplicate primaries, orphan siblings and a secondary with a different packed key', () => {
  assert.throws(() => trial([wing(0), wing(0)]), /duplicate/)
  assert.throws(() => trial([wing(0, 120)]), /source|wing/)
  assert.throws(() => trial([wing(0), { ...wing(0, 120), replaces: wing(400).replaces }]), /source|key|bounds/)
})

test('an empty selection is distinct from the full set and never falls back to it', () => {
  const result = trial([{ ...wing(0), trade: 'cafe' }, wing(300)], [{ x: 31, z: 6 }])
  assert.deepEqual(result.homes, [])
  assert.equal(result.held.length, 2)
  assert.deepEqual(result.section, encodeHouses([]))
})

test('upper height limits and saturated source keys stay out', () => {
  const result = trial([{ ...wing(0), floors: 10 }, { ...wing(300), eave2dm: 255 }, wing(600)], [], ({ sources }) => {
    sources[2].saturated = true
  })
  assert.deepEqual(result.held.map(h => h.reasons), [['height'], ['height'], ['protected']])
})

test('do not assign a parcel to one of several possible buildings', () => {
  const result = trial([wing(0), wing(300), wing(600), wing(900)], [], ({ sources }) => {
    sources[0].parcel.status = 'multi_building'
    sources[1].parcel.status = 'ambiguous'
    delete sources[2].parcel
    sources[3].facts.place_categories.push('restaurant')
  })
  assert.deepEqual(result.held.map(h => h.reasons), [['use'], ['use'], ['use'], ['retail']])
})

test('review shop registrations while allowing a landlord registration', () => {
  const result = trial([wing(0), wing(300)], [], ({ sources }) => {
    sources[0].facts.registered_naics.push('722511')
    sources[1].facts.registered_naics.push('531110')
  })
  assert.deepEqual(result.homes, [wing(300)])
  assert.deepEqual(result.held[0].reasons, ['retail'])
})

test('zero eaves and alternate spellings of the eave cap need review', () => {
  const result = trial([{ ...wing(0), eave2dm: 0 }, { ...wing(300), eave2dm: undefined, eave_2dm: 255 }])
  assert.deepEqual(result.held.map(h => h.reasons), [['height'], ['height']])
})

test('flat city censuses use the same all split as the baker', () => {
  const result = trial([wing(0)], [], ({ sources, census, summary }) => {
    delete census.splits
    census.buildings = sources
    summary.splits = ['all']
  })
  assert.deepEqual(result.homes, [wing(0)])
})

test('private output cannot cross a symlink into a worktree', () => {
  mkdirSync(join(dist, 'repo'))
  save('repo/.git', 'gitdir: elsewhere')
  symlinkSync(join(dist, 'repo'), join(dist, 'alias'), 'dir')
  assert.throws(() => privateOutput(join(dist, 'alias', 'new')), /outside git/)
  assert.equal(privateOutput(join(dist, 'new')), join(dist, 'new'))
})
