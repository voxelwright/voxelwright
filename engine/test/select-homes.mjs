// #2580. Exercise the offline residential trial on real WRL1 + HSE1 bytes and a synthetic city.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { encodeHouses, give, openCore, readHouseSection, STYLES } from '../sf/houses.ts'
import { placeRulesBin, rulesFile } from '../sf/place-rules.ts'
import { letFronts, onHouseLot, tenancies } from '../page/whole-houses.ts'
import { surveyGables } from '../sf/survey-gables.ts'
import { privateOutput, selectHomes } from '../sf/select-homes.ts'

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
function trial(records, shops = [], change = () => {}, measuredGables = false, singleHomes = false) {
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
  return selectHomes({ dist, manifest: join(dist, 'census.json'), summary, file: join(dist, 'records.json'), wasm, measuredGables, singleHomes })
}

const oneHome = { ...wing(0), style: 'StuccoApartment', depth: 180, floors: 1, eave2dm: 36, wallCi: 36, trade: 'garages', seed: 620 }
function agreed({ sources }) {
  Object.assign(sources[0].facts, { use: 'house', units: 1, units_assessor: 1, units_land_use: 1, agreed_units: 1 })
}
test('one dwelling needs an explicit trial, agreeing sources, an undivided lot and room to fit', () => {
  const previous = trial([oneHome], [], agreed)
  const next = trial([oneHome], [], agreed, false, true)
  assert.deepEqual(previous.homes, [oneHome])
  assert.deepEqual(next.homes, [{ ...oneHome, singleHome: true }])
  assert.equal(next.inputs.singleHomes.fitted, 1)
  assert.deepEqual(next.section, encodeHouses(next.homes))
  assert.equal(next.section.at(-1), 1)
  for (const change of [{ agreed_units: true }, { agreed_units: null }, { agreed_units: 2 }, { agreed_units: undefined },
    { units_land_use: 2 }, { units_assessor: null }, { use: 'flats' }]) {
    const result = trial([oneHome], [], t => { agreed(t); Object.assign(t.sources[0].facts, change) }, false, true)
    assert.deepEqual(result.section, previous.section)
    assert.equal(result.inputs.singleHomes.fitted, 0)
  }
  for (const rows of [[oneHome, wing(0, 120)], [{ ...oneHome, depth: 150 }], [{ ...oneHome, floors: 2 }]]) {
    assert.deepEqual(trial(rows, [], agreed, false, true).section, encodeHouses(rows))
  }
  assert.equal(trial([oneHome], [{ x: 5, z: 5 }], agreed, false, true).homes.length, 0)
  assert.throws(() => trial([{ ...oneHome, singleHome: true }]), /singleHome/)
})

test('single-home plans round-trip as the only extra and require a buildable design in JSON and binary', () => {
  const home = { ...oneHome, singleHome: true }
  const bytes = encodeHouses([home])
  assert.equal(bytes.at(-1), 1)
  assert.deepEqual(encodeHouses(bytes), bytes)
  assert.deepEqual(encodeHouses([{ ...oneHome, singleHome: false }]), encodeHouses([oneHome]))
  for (const singleHome of [1, 'true', null]) assert.throws(() => encodeHouses([{ ...oneHome, singleHome }]), /singleHome/)
  assert.throws(() => encodeHouses([{ ...home, depth: 150 }]), /single home/)
  const short = encodeHouses([{ ...oneHome, depth: 150, trimCi: 9 }])
  short[short.length - 1] = 1
  assert.throws(() => encodeHouses(short), /single home/)
  bytes[bytes.length - 1] = 2
  assert.throws(() => encodeHouses(bytes), /HSX2/)
})

test('one point on a secondary wing holds the entire source and every other site claiming it', () => {
  const records = [wing(0), wing(0, 120), wing(205), wing(600), wing(600, 120)]
  const result = trial(records, [{ x: 20.1, z: 5 }])
  assert.deepEqual(result.homes, records.slice(3))
  assert.deepEqual(result.held.map(h => h.reasons), [['survey', 'directory'], ['survey', 'directory']])
  assert.deepEqual(result.section, encodeHouses(records.slice(3)))
  const core = openCore(wasm)
  give(core, Buffer.concat([rules, result.section]), core.world_rules_load, 'homes')
  assert.equal(core.core_mem_stat(22), 0, 'loading homes builds zero houses')
  assert.equal(onHouseLot(core)(201, 50), false)
  assert.equal(onHouseLot(core)(720, 50), true)
  assert.equal(onHouseLot(core, true)(720, 50), false)
  assert.equal(core.core_mem_stat(22), 0, 'onHouseLot queries build zero houses')
})

test('a building that brings no shop of its own keeps the ones the directory has there', () => {
  // Two lots of 100 by 100 cells side by side: a house with its own shop, and a tower that is let out.
  const rows = [[0, 0, 0, 0, 0, 100, 100, 0], [1, 300, 0, 0, 0, 100, 100, 1]]
  const core = { whole_house: (i, which) => rows[i]?.[which] ?? NaN }
  assert.deepEqual([50, 350].map(x => onHouseLot(core)(x, 50)), [true, false])
  assert.deepEqual([50, 350].map(x => onHouseLot(core, true)(x, 50)), [false, true])
})

test('every tenant gets a front of its own, the nearest that looks its way', () => {
  // A tower turned a quarter, with three fronts along its street side and one round the corner.
  const quarter = Math.PI / 2, rows = [[0, 300, 0, 0, quarter, 200, 200, 1]]
  const fronts = [[3, 0, 0, -1, 5, 0], [9, 0, 0, -1, 5, 0], [15, 0, 0, -1, 5, 0], [0, 6, -1, 0, 4, 0]]
  const core = { whole_house: (i, which) => rows[i]?.[which] ?? NaN, whole_house_front: (i, k, which) => fronts[k]?.[which] ?? NaN }
  const told = letFronts(core)
  assert.deepEqual(told.map(f => [f.x, f.z, f.nx, f.nz, f.w].map(v => Math.round(v * 10) / 10 + 0)), [[30, 3, 1, 0, 5], [30, 9, 1, 0, 5], [30, 15, 1, 0, 5], [24, 0, 0, -1, 4]])
  const shop = (n, x, z, nx = 1, nz = 0) => ({ n, x, z, nx, nz, w: 14 })
  const shops = [shop('a', 31, 8), shop('b', 31, 9.5), shop('c', 31, 10), shop('d', 31, 9), shop('round', 25, 0.4, 0, -1), shop('back', 10, 9, -1, 0)]
  const seats = tenancies(shops, told)
  assert.deepEqual(['a', 'b', 'c', 'd'].map(n => seats.get(shops.find(s => s.n === n)).z).sort((p, q) => p - q), [3, 7.75, 10.25, 15], 'four shops behind three fronts, two side by side')
  assert.deepEqual(['a', 'b', 'c', 'd'].map(n => seats.get(shops.find(s => s.n === n)).w).sort((p, q) => p - q), [2.5, 2.5, 5, 5])
  for (const s of seats.values()) assert.ok(s.fw < s.w || s.fw < 4.5, 'a board is no wider than its front')
  assert.equal(Math.round(seats.get(shops[4]).x), 24)
  assert.equal(seats.get(shops[4]).w, 4)
  assert.equal(seats.has(shops[5]), false, 'no front looks its way')
})

test('a building\'s own board has the name of the shop nearest to it, and blades keep clear of it', () => {
  const shop = (n, x, z) => ({ n, x, z, nx: 1, nz: 0, w: 14, bl: 1 })
  const front = (z, w, board) => ({ x: 30, z, nx: 1, nz: 0, w, board })
  // One front with a board on its own wall and two shops, one whose board is out over a walk, and one with none.
  const own = [300.8, 32, 40], out = [326, 40, 140], shops = [shop('near', 31, 4), shop('far', 31, 6.5), shop('walk', 31, 14), shop('plain', 31, 24)]
  const [near, , walk, plain] = shops.map(s => tenancies(shops, [front(4, 6, own), front(14, 6, out), front(24, 5)]).get(s))
  assert.deepEqual([near.board, walk.board, plain.board], [own, out, undefined])
  assert.deepEqual([near.fw, walk.fw], [0, 0], 'no second fascia over the building\'s')
  assert.ok(plain.fw > 4)
  assert.equal(walk.bl, 0, 'a blade under a walk is hidden by its posts')
  assert.equal(near.bl, 1)
  // Two behind one front: one board, and a blade at each end of it, not before the name.
  const [a, b] = shops.slice(0, 2).map(s => tenancies(shops.slice(0, 2), [front(4, 6, own)]).get(s))
  assert.deepEqual([a.board, b.board].filter(Boolean), [own])
  const ends = [a, b].map(s => s.z - s.nx * s.ba).toSorted((p, q) => p - q)
  assert.deepEqual(ends, [1, 7])
})

test('a corner building front prefers own-lot tenants, preserves unclaimed fallback, and never steals neighbours (#3231)', () => {
  // Corner building at x=[21.6..30], z=[0..25] (turn = pi/2):
  //   k=0: corner front on east street (nx=1, nz=0) centered at z=3.9, w=7.2 (meets corner at z=0.3)
  //   k=1: corner flank on north street (nx=0, nz=-1) centered at x=27.0, w=4.8 (meets corner at x=29.4)
  // Plus a separate building further down the north street with an unclaimed front at x=12, z=0.
  const rows = [
    [0, 300, 0, 0, Math.PI / 2, 250, 84, 1],
    [1, 150, 0, 0, 0, 60, 120, 1],
  ]
  const fronts = [
    [
      [3.9, 0, 0, -1, 7.2, 0, 3.9, 3.0, 0],
      [0, 3.0, -1, 0, 4.8, 0, 0, 3.0, 3.0],
    ],
    [
      [3.0, 0, 0, -1, 5.0, 0, 3.0, 3.0, 0],
    ],
  ]
  const core = { whole_house: (i, which) => rows[i]?.[which] ?? NaN, whole_house_front: (i, k, which) => fronts[i]?.[k]?.[which] ?? NaN }
  const told = letFronts(core)
  const cornerOnSide = { n: 'Trad Bone Broth', x: 30.2, z: 3.9, nx: 1, nz: 0, w: 5.7 }
  const neighborA = { n: 'French Tulip', x: 20.4, z: 0.4, nx: 0, nz: -1, w: 7.1 }
  const neighborB = { n: 'Dumpling Kitchen', x: 8.0, z: 0.4, nx: 0, nz: -1, w: 8.1 }
  const neighborC = { n: 'Mesopotamia Kitchen', x: 3.5, z: 0.4, nx: 0, nz: -1, w: 5.6 }
  // 1. With only the corner building's fronts: corner tenant claims east bay and reserves its north wraparound
  //    board so neighboring buildings' shops cannot steal the wraparound or cram into an occupied front.
  const cornerOnly = tenancies([cornerOnSide, neighborA, neighborB, neighborC], told.slice(0, 2))
  assert.deepEqual(cornerOnly.get(cornerOnSide)?.board, told[0].board)
  assert.deepEqual(cornerOnly.get(cornerOnSide)?.wrapBoards, [told[1].board], 'untenanted orthogonal wraparound board carries the corner tenant name')
  assert.equal(cornerOnly.has(neighborA), false, 'adjacent building shop must not steal the corner shop wraparound board')
  assert.equal(cornerOnly.has(neighborB), false, 'down-block shop must not cram into an occupied front')
  assert.equal(cornerOnly.has(neighborC), false, 'down-block shop must not cram into an occupied front')
  // 2. When a separate building has an unclaimed front within TENANT_REACH, an unseated shop falls back to it
  //    rather than hanging an orphan wall sign, while the other neighbor still stays unseated.
  const withFallback = tenancies([cornerOnSide, neighborA, neighborB], told)
  assert.equal(withFallback.get(neighborA)?.board, told[2].board, 'unseated shop falls back to unclaimed nearby front')
  assert.equal(withFallback.has(neighborB), false, 'second cross-lot neighbor never crams into the now-occupied front')
})

test('a corner tenant names its untenanted orthogonal wraparound board deterministically without overwriting a second tenant (#3231)', () => {
  const rows = [[0, 300, 0, 0, Math.PI / 2, 250, 84, 1]]
  const fronts = [
    [3.9, 0, 0, -1, 7.2, 0, 3.9, 3.0, 0],
    [11.5, 0, 0, -1, 7.2, 0, 11.5, 3.0, 0],
    [0, 3.0, -1, 0, 4.8, 0, 0, 3.0, 3.0],
  ]
  const core = { whole_house: (i, which) => rows[i]?.[which] ?? NaN, whole_house_front: (i, k, which) => fronts[k]?.[which] ?? NaN }
  const told = letFronts(core)
  const mainTenant = { n: 'Trad Bone Broth', x: 29.5, z: 0.2, nx: 0, nz: -1, w: 5.7 }
  const forward = tenancies([mainTenant], told).get(mainTenant)
  const reversed = tenancies([mainTenant], [...told].reverse()).get(mainTenant)
  assert.ok(forward?.board, 'corner tenant claims its own main-street board')
  assert.deepEqual(forward?.wrapBoards, [told[0].board], 'untenanted orthogonal corner-wrap board carries the corner tenant name, not the second bay down the block')
  assert.deepEqual(reversed?.wrapBoards, forward?.wrapBoards, 'wrapBoards assignment is invariant to front list order')

  const sideTenant = { n: 'Sanchez Espresso', x: 30.2, z: 3.9, nx: 1, nz: 0, w: 6.0 }
  const bothTenants = tenancies([mainTenant, sideTenant], told)
  assert.equal(bothTenants.get(mainTenant)?.wrapBoards, undefined, 'when a second tenant occupies the side-street corner bay, it keeps its own board')
  assert.deepEqual(bothTenants.get(sideTenant)?.board, told[0].board)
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

// Tiny, level BAY1 blocks. The height samples are absolute even on a raised foundation.
function roofBlock({ x = 0, cx = x + 200, width = 80, depth = 140, angle = 0, offset = 0, shape = 'gable', copies = 1 } = {}) {
  const size = 400, gw = 41, tw = 112, cz = 200
  const c = Math.cos(angle), s = Math.sin(angle)
  const at = (u, v) => [Math.round(cx + c * u - s * v), Math.round(cz + s * u + c * v)]
  const w = width / 2, d = depth / 2
  const points = [at(-w, -d), at(w, -d), at(w, d), at(-w, d)]
  if (shape === 'notch') points.splice(2, 0, at(w, 0), at(0, 0), at(0, d))
  if (shape === 'hole') points.push(at(-5, -5), at(-5, 5), at(5, 5), at(5, -5))
  const xs = points.map(p => p[0]), zs = points.map(p => p[1])
  const replaces = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)]
  const home = { ...wing(0), replaces, corner: points[0], toward: points[1], depth }
  home.id = encodeHouses([home]).readBigUInt64LE(8).toString(16).padStart(16, '0')
  const top = 64 + gw * gw * 2, rows = top + tw * tw * 4, verts = rows + copies * 24
  const tile = Buffer.alloc(verts + points.length * 12)
  const put = (i, words) => words.forEach((n, j) => tile.writeInt32LE(n, i + 4 * j))
  put(0, [0x31594142, x, 0, size, 10, gw, x, 0, 5, tw, x - 80, -80, copies, points.length, 0, 0])
  for (let i = 64; i < top; i += 2) tile.writeInt16LE(400, i)
  for (let j = 0; j < tw; j++) for (let i = 0; i < tw; i++) {
    const dx = x - 80 + (i + .5) * 5 - cx, dz = (j + .5) * 5 - 80 - cz
    const u = dx * c + dz * s, v = dz * c - dx * s
    let h = 500 - .5 * Math.abs((shape === 'transverse' ? v : u) - offset)
    if (shape === 'flat' || (shape === 'weak' && v < -d / 2) || (shape === 'weakRear' && v > d / 2)) h = 493
    if (shape === 'hipFront') h = Math.min(h, 500 - .5 * (w - (v + d)))
    if (shape === 'midGap' && Math.abs(v) < .15 * d) h = 500 - .5 * w
    if (shape === 'missing') h = -32768
    tile.writeInt16LE(Math.round(h), top + 2 * (j * tw + i))
  }
  for (let i = 0; i < copies; i++) put(rows + 24 * i, [0, points.length, 1, 1, 30, 400])
  points.forEach(([a, b], i) => {
    const last = i === points.length - 1 || (shape === 'hole' && i === 3)
    put(verts + 12 * i, [a, b, last ? 4 : 0])
  })
  return { home, x, tile }
}

function surveyInput(...blocks) {
  const tiles = {}
  for (const { x, tile } of blocks) {
    const id = (x / 400) + '_0', path = id + '.bay'
    save('sf/' + path, tile)
    tiles[id] = { path, bytes: tile.length, sha256: sha(tile) }
  }
  const manifest = JSON.stringify({ levels: [{ level: 0, size: 400, gstep: 10, tiles }] })
  const release = sha(manifest)
  save('sf/manifest.json', manifest)
  save('sf/current.json', JSON.stringify({ release, manifest: 'manifest.json' }))
  return { dist, release, homes: blocks.map(b => b.home), wasm }
}

test('a measured roof incompatible with its house cannot be baked from JSON or binary', () => {
  const home = { ...wing(0), corner: [0, 0], toward: [86, 0], depth: 192, style: 'ModernFlat', trade: 'garages',
    floors: 1, detailFlags: 37, eave2dm: 31, roofExtra: 1, gableRiseDm: 18 }
  const bytes = encodeHouses([home])
  assert.deepEqual(encodeHouses(bytes), bytes)
  for (const data of [JSON.stringify([home]), bytes]) {
    save('good-roof', data)
    assert.deepEqual(readHouseSection(join(dist, 'good-roof'), wasm, rules), bytes)
    assert.throws(() => readHouseSection(join(dist, 'good-roof'), wasm, Buffer.alloc(0)), /core refused/)
  }
  for (const style of ['VictorianFlat', 'Edwardian']) {
    save('bad-roof.json', JSON.stringify([{ ...home, style }]))
    assert.throws(() => readHouseSection(join(dist, 'bad-roof.json'), wasm, rules), /core refused.*gable/)
    const forged = Buffer.from(bytes)
    forged[8 + 28] = STYLES.indexOf(style)
    save('bad-roof.hse1', forged)
    assert.throws(() => readHouseSection(join(dist, 'bad-roof.hse1'), wasm, rules), /core refused.*gable/)
    assert.throws(() => encodeHouses(forged), /core refused.*gable/)
  }
  assert.throws(() => encodeHouses([home, wing(0, 96)]), /core refused.*gable/)
})

test('only an opted-in home with one flat, matching roof and sufficient clearance changes', () => {
  const blocks = Array.from({ length: 6 }, (_, i) => roofBlock({ x: 400 * i, shape: i === 1 ? 'flat' : 'gable' }))
  const survey = surveyInput(...blocks)
  const homes = survey.homes.map(r => ({ ...r, foot: 420, eave2dm: 35, style: 'ModernFlat', trade: 'garages',
    floors: 1, detailFlags: 37, entryStyle: 'recessed_alcove' }))
  homes[2].foot = 449 // the usable rooms would force the eave too high
  homes[4].roofExtra = 2 // preserve an authored edge
  const configure = ({ pointer, sources, census, summary }) => {
    pointer.manifest = 'manifest.json'
    pointer.release = census.release = summary.release = survey.release
    for (const s of sources) Object.assign(s.facts, { use: 'house', units: 1 })
    sources[3].facts.units = 2
    sources[5].special = true
  }
  const plain = trial(homes, [], configure)
  assert.deepEqual(plain.homes, homes.slice(0, 5))
  const seen = trial(homes, [], configure, true)
  assert.deepEqual(seen.held, plain.held)
  assert.deepEqual(seen.homes.slice(1), homes.slice(1, 5))
  const fit = surveyGables(survey)[0]
  const eave2dm = Math.round((fit.eave - 420) / 2)
  const gableRiseDm = Math.round(fit.ridge - 420) - 2 * eave2dm
  assert.deepEqual(seen.homes[0], { ...homes[0], roofExtra: 1, eave2dm, gableRiseDm })
  assert.deepEqual(seen.section, encodeHouses(seen.homes))
  const reversed = trial([...homes].reverse(), [], ({ pointer, sources, census, summary }) =>
    configure({ pointer, sources: [...sources].reverse(), census, summary }), true)
  assert.deepEqual(reversed.homes.reverse(), seen.homes)
})

test('survey returns absolute Y in input order across owner tiles and both principal axes', () => {
  const opts = surveyInput(roofBlock({ x: -400 }), roofBlock({ shape: 'flat' }),
    roofBlock({ x: 400, width: 140, depth: 80, angle: Math.atan2(3, 4) }))
  const before = structuredClone(opts.homes)
  assert.deepEqual(surveyGables({ ...opts, homes: [] }), [])
  const out = surveyGables(opts)
  assert.deepEqual(opts.homes, before)
  assert.equal(out[1], null)
  for (const [i, eave] of [[0, 480], [2, 465]]) {
    assert.ok(Math.abs(out[i]?.ridge - 500) < 1)
    assert.ok(Math.abs(out[i]?.eave - eave) < 1)
  }
  assert.deepEqual(surveyGables({ ...opts, homes: before.reverse() }), out.reverse())
})

test('a seam belongs to the midpoint tile even when a neighbor has a different fit', () => {
  const owner = roofBlock({ cx: 0 }), neighbor = roofBlock({ x: -400, cx: 0, shape: 'flat' })
  const homes = [owner.home]
  const expected = surveyGables(surveyInput(owner))
  assert.ok(expected[0])
  assert.deepEqual(surveyGables({ ...surveyInput(neighbor, owner), homes }), expected)
  assert.deepEqual(surveyGables({ ...surveyInput(neighbor), homes }), [null])
})

test('survey withholds ambiguous, missing, split and mismatched lots', () => {
  for (const copies of [0, 2]) assert.deepEqual(surveyGables(surveyInput(roofBlock({ copies }))), [null])
  const opts = surveyInput(roofBlock()), [h] = opts.homes
  const sibling = { ...h, id: h.id + '_w1', ornament: 64 }
  const opposite = { ...h, corner: [240, 270], toward: [160, 270] }
  assert.deepEqual(surveyGables({ ...opts, homes: [opposite] }), surveyGables(opts))
  for (const homes of [[h, h], [h, sibling], [sibling, h], [sibling]]) {
    assert.deepEqual(surveyGables({ ...opts, homes }), homes.map(() => null))
  }
  for (const change of [{ id: wing(0).id }, { corner: [170, 130], toward: [230, 130] },
    { corner: [170, 130], toward: [250, 130] }, { depth: 70 }, { corner: [175, 125], toward: [253, 142] }]) {
    assert.deepEqual(surveyGables({ ...opts, homes: [{ ...h, ...change }] }), [null])
  }
  assert.deepEqual(surveyGables({ ...surveyInput(), homes: [h] }), [null])
})

test('survey rejects offset or transverse ridges, hips, breaks and weak or missing scans', () => {
  const controls = ['transverse', 'weak', 'weakRear', 'missing', 'hipFront'].map(shape => ({ shape }))
  controls.push({ offset: 12 }, { shape: 'hipFront', depth: 180 }, { shape: 'midGap', depth: 160 })
  for (const props of controls) {
    const block = roofBlock(props), core = openCore(wasm)
    give(core, block.tile, core.bay_load, 'control')
    assert.equal(core.bay_roof_kind(0, 0), props.shape === 'missing' ? 0 : 3)
    assert.deepEqual(surveyGables(surveyInput(block)), [null], JSON.stringify(props))
  }
})

test('a fitted gable requires a single near-rectangular ring and complete survey coverage', () => {
  for (const shape of ['notch', 'hole']) {
    const block = roofBlock({ shape }), core = openCore(wasm)
    give(core, block.tile, core.bay_load, 'irregular building')
    assert.equal(core.bay_roof_kind(0, 0), 3)
    assert.ok(Number.isNaN(core.bay_roof_section(0, 0, 12)))
    assert.deepEqual(surveyGables(surveyInput(block)), [null])
  }
  const clipped = roofBlock({ cx: 0, width: 170, depth: 160 }), core = openCore(wasm)
  give(core, clipped.tile, core.bay_load, 'partially surveyed building')
  assert.equal(core.bay_roof_section(0, 0, 12), 160)
  assert.deepEqual(surveyGables(surveyInput(clipped)), [null])
})

test('survey checks the release pin, manifest, tile hash and actual BAY1 owner', () => {
  const block = roofBlock(), opts = surveyInput(block)
  assert.throws(() => surveyGables({ ...opts, release: sha('other') }), /release/)
  save('sf/manifest.json', '{}')
  assert.throws(() => surveyGables(opts), /digest/)
  surveyInput(block)
  block.tile.writeInt32LE(400, 24)
  save('sf/0_0.bay', block.tile)
  assert.throws(() => surveyGables(opts), /digest/)
  assert.throws(() => surveyGables(surveyInput(block)), /BAY1/)
  const two = surveyInput(roofBlock(), roofBlock({ x: 400 }))
  save('sf/1_0.bay', 'corrupt second tile')
  assert.throws(() => surveyGables(two), /digest/)
})
