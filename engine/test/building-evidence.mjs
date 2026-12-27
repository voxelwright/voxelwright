// Whether test/keep-buildings.mjs (#2580) keeps a building only on evidence that is whole, of this build and at one with itself.
// A made-up release of three buildings. The survey is a script that prints lines of the native one's form. The walks are the
// real player's, through the real test/walk-buildings.mjs, over a real core that holds only a street.
//
//   node --test test/building-evidence.mjs [CORE_WASM=another/core.wasm]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { copyRows, parsePart, planRows, readSurvey, readWalks, routeRows, surveyLimits, tilesOf, walkPartitions } from './keep-buildings.mjs'
import { recordDigest, sha } from './lib/walk-evidence.mjs'

const here = import.meta.dirname, WASM = resolve(process.env.CORE_WASM || join(here, '../page/core.wasm')), Y = 2400
const keyOf = (west, north, wide, deep) => ((BigInt(west + (1 << 20)) << 43n) | (BigInt(north + (1 << 20)) << 22n) | (BigInt(wide) << 11n) | BigInt(deep)).toString(16).padStart(16, '0')
// In rising order, as a section has them. B's street is walled off. C reaches over two tiles.
const A = keyOf(1000, 4000, 100, 100), B = keyOf(1600, 4000, 100, 100), C = keyOf(2380, 4000, 100, 100), NOBODY = keyOf(1, 1, 9, 9)

const plansOf = (rows) => {
  const out = Buffer.alloc(8 + rows.reduce((n, r) => n + (r.core ? 24 : 20), 0))
  out.write('BPL1', 'latin1'); out.writeUInt32LE(rows.length, 4)
  let at = 8
  for (const { key, core } of rows) {
    out.writeBigUInt64LE(BigInt(`0x${key}`), at); out.writeInt16LE(Y - 1, at + 16); out.writeUInt16LE(60 | (core ? 0x8000 : 0), at + 18)
    at += core ? 24 : 20
  }
  return out
}
const routeOf = (key, x, floors = [Y - 1]) => `${key} open 0 ${[[x, 3940], [x, 4016], [x, 3960], [x, 3993], ...Array(5).fill([x, 4010])].flat().join(' ')} ${floors.join(' ')}\n`
const ROUTES = { [A]: routeOf(A, 1000), [B]: routeOf(B, 1600), [C]: routeOf(C, 2380) }
// A and B with a door on open ground instead: the kerb is 6 m on from the approach, round a bend.
const YARDS = Object.fromEntries([[A, 1000], [B, 1600]].map(([key, x]) => [key, { route: ROUTES[key].replace(' open ', ' open-yard '), way: `${key} ${x} 3940 ${x} 3910 ${x + 20} 3880\n` }]))
const COPIES = { [A]: `${A} 0 2470 /elsewhere/tiles/0/0_1.bay\n`, [B]: `${B} 1 2470 /elsewhere/tiles/0/0_1.bay\n`, [C]: `${C} 2 2470 /elsewhere/tiles/0/0_1.bay\n${C} 0 2470 /elsewhere/tiles/0/1_1.bay\n` }

const read = (key, { floors = 1, missing = 0, reviews = 0, door = 'street' } = {}) => `${key} read ${floors} 40 900 panes 4 4 0 0 1 missing ${missing} landmarks 0 reviews ${reviews} door ${door}\n`
const yardRead = (key) => read(key, { door: 'yard' })
const place = (key, what) => `${key} ${what} floor 0 cells 3 low 1 2 3 high 1 2 4 at 1 2 3 inward -0.0476 -0.9989\n`
const access = (key, shares = '1') => `${key} access ${shares}\n${key} shell 2470 ${Y + 59} 0\n`
const survey = (text, exit = 0, counts = {}) => ({ text, exit, said: `${new Set(text.trim().split('\n').map((l) => l.split(' ')[0])).size} buildings, ${JSON.stringify(counts)}` })

/** A built city of these buildings, and everything the tool is given about it. */
function city(t, keys, { walls, floors, yards = [], boxes = [], road = 'residential', single = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-evidence-')), at = (...names) => join(dir, ...names)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(at('dist/bay'), { recursive: true })
  const plans = plansOf(keys.map((key, n) => ({ key, core: n === 1 }))), rules = Buffer.concat([Buffer.from('WRL1 and towers'), plans])
  const files = { 'heroes.json': '[{"sort":1,"at":[37.79,-122.39],"toward":[37.78,-122.39],"foot":4.1}]' }
  for (const name of ['marks-squares.bin', 'marks.bin', 'kerbs.bin', 'bridges.bin', 'landmarks.bin', 'tunnels.bin']) files[name] = name
  for (const [name, bytes] of Object.entries(files)) writeFileSync(at('dist/bay', name), bytes)
  const digests = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha(bytes)])), core = sha(readFileSync(WASM))
  writeFileSync(at('dist/bay', `rules-${sha(rules)}.bin`), rules)
  const tiles = Object.fromEntries(['0_1', '1_1'].map((name) => [name, { path: `tiles/0/${name}.bay`, bytes: name.length, sha256: sha(name) }]))
  const buildings = { version: 1, source: sha('survey'), rulesSha256: sha(rules), coreSha256: core, serverCoreSha256: core, inputs: digests, placesSha256: sha('places') }
  const roads = JSON.stringify({ roads: [{ highway: road, line: [[0, 3820], [2000, 3820]], lanes: 1, bridge: 'no', tunnel: 'no' }], closed: [] })
  const graph = { west: { path: 'roads.json', sha256: sha(roads) } }
  const manifest = JSON.stringify({ version: 1, graph, levels: [{ level: 0, size: 2500, tiles }], buildings }), release = sha(manifest), root = at('dist/sf/releases', release)
  mkdirSync(join(root, 'tiles/0'), { recursive: true })
  for (const name of Object.keys(tiles)) writeFileSync(join(root, `tiles/0/${name}.bay`), name)
  writeFileSync(join(root, 'roads.json'), roads)
  writeFileSync(join(root, 'manifest.json'), manifest)
  writeFileSync(at('dist/sf/current.json'), JSON.stringify({ version: 1, release, rulesSha256: sha(rules), buildings: 1, manifest: `releases/${release}/manifest.json` }))
  writeFileSync(at('plans.bpl1'), plans)
  writeFileSync(at('routes'), keys.map((key) => (yards.includes(key) ? YARDS[key].route : ROUTES[key])).join('') + `${NOBODY} low-roof\n`)
  const ways = yards.map((key) => single ? `${key} 1000 3940\n` : YARDS[key].way).join('')
  writeFileSync(at('ways'), ways)
  // The fitter gets the graph of this release, its original rules and the yard copies alone.
  const yardPlans = plansOf(keys.map((key, n) => ({ key, core: n === 1 })).filter(({ key }) => yards.includes(key)))
  writeFileSync(at('fit'), `#!${process.execPath}
const fs = require('node:fs'), assert = require('node:assert/strict'), path = require('node:path')
if (process.argv[2] === '--check-kerbs') {
  fs.accessSync(path.join(process.argv[3], 'src/bay/approach.rs'))
  process.stdout.write('kerb rules match\\n')
  process.exit(0)
}
const [bay, rules, marks, plans, copies, mode, paths, streets] = process.argv.slice(2)
assert.equal(copies, '--copies'); assert.equal(mode, '--doorless')
assert.equal(fs.readFileSync(rules, 'utf8'), 'WRL1 and towers')
assert.equal(bay, path.dirname(rules))
for (const f of ['kerbs.bin', 'bridges.bin', 'tunnels.bin', 'marks.bin', 'landmarks.bin']) assert.equal(fs.readFileSync(path.join(bay, f), 'utf8'), f)
assert.ok(fs.readFileSync(marks, 'utf8').startsWith('1 '))
const input = fs.readFileSync(0, 'utf8').trim().split('\\n').map(line => line.split(' '))
assert.deepEqual(input.map(row => row[0]), ${JSON.stringify(keys.filter((k) => yards.includes(k)))})
for (const row of input) {
  const inputTile = row.slice(3).join(' ')
  assert.equal(inputTile, path.join(bay, 'tiles/0/0_1.bay'))
  assert.equal(fs.readFileSync(path.join(bay, 'manifest.json'), 'utf8'), ${JSON.stringify(manifest)})
  assert.equal(fs.readFileSync(inputTile, 'utf8'), '0_1')
  assert.equal(fs.readFileSync(path.join(path.dirname(row.slice(3).join(' ')), '1_1.bay'), 'utf8'), '1_1')
}
if (!fs.readFileSync(streets, 'utf8').includes('\\npublic 0 3820 2000 3820 ')) process.exit(2)
fs.writeFileSync(plans, Buffer.from('${yardPlans.toString('hex')}', 'hex'))
fs.writeFileSync(paths, ${JSON.stringify(ways)})
process.stdout.write(${JSON.stringify(keys.filter((k) => yards.includes(k)).map((k) => YARDS[k].route).join(''))})
`)
  chmodSync(at('fit'), 0o755)
  writeFileSync(at('copies'), keys.map((key) => COPIES[key]).join('') + `${NOBODY} 7 99 /elsewhere/0_0.bay\n`)
  // The survey: what it prints is in survey.json, by kind and part.
  const said = (runs) => writeFileSync(at('survey.json'), JSON.stringify(runs))
  said({ 'walls 1/1': walls, 'access 1/1': floors })
  writeFileSync(at('survey'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2)
const run = JSON.parse(fs.readFileSync(${JSON.stringify(at('survey.json'))}))[(args.includes('--access') ? 'access ' : 'walls ') + args[args.indexOf('--part') + 1]]
for (const line of fs.readFileSync(0, 'utf8').trim().split('\\n')) fs.accessSync(line.split(' ')[3])
if (!fs.readFileSync(args[2], 'utf8').startsWith('1 ')) process.exit(1)
fs.writeSync(1, run.text); fs.writeSync(2, run.said + '\\n'); process.exit(run.exit)
`)
  chmodSync(at('survey'), 0o755)
  // The city the walker is given: a street, and a wall across it before B's door.
  writeFileSync(at('street.mjs'), `
import { ground } from ${JSON.stringify(pathToFileURL(join(here, '../ground.mjs')).href)}
import { createLab, openCore } from ${JSON.stringify(pathToFileURL(join(here, 'lib/drive-lab.mjs')).href)}
export async function openCity(dist) {
  const held = await ground(dist)
  const { core } = createLab(openCore(${JSON.stringify(WASM)}), [[900, 1700, ${Y - 3}, ${Y}, 3800, 4200, 6], [1500, 1700, ${Y}, ${Y + 40}, 3970, 3973, 7], ...${JSON.stringify(boxes)}])
  return { core: { ...core, bay_room_floor: () => ${Y - 1} }, stream: async () => {}, releaseLanding: () => true, tally: { came: 0, went: 0, most: 0 }, source: { release: held.release }, held }
}`)
  writeFileSync(at('hook.mjs'), `
import { registerHooks } from 'node:module'
registerHooks({ resolve: (name, from, next) => (name === './lib/city-core.mjs' ? { url: ${JSON.stringify(pathToFileURL(at('street.mjs')).href)}, shortCircuit: true } : next(name, from)) })`)
  const run = (step, ...more) => {
    const args = ['--dist', at('dist'), '--plans', at('plans.bpl1'), '--routes', at('routes'), '--copies', at('copies'), '--out', at('out'), ...(yards.length ? ['--ways', at('ways')] : [])]
    const needs = step === 'walls' || step === 'access' ? ['--survey', at('survey')] : ['--core', WASM]
    const ran = spawnSync(process.execPath, ['--import', pathToFileURL(at('hook.mjs')).href, join(here, 'keep-buildings.mjs'), step, ...args, ...needs, ...(step === 'decide' && yards.length ? ['--fitter', at('fit')] : []), ...more], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(at('hook.mjs')).href}` } })
    return { code: ran.status, said: ran.stdout + ran.stderr }
  }
  const ok = (step, ...more) => { const r = run(step, ...more); assert.equal(r.code, 0, r.said); return r }
  const text = (name) => readFileSync(at('out', name), 'utf8')
  return { at, run, ok, said, text, root }
}

test('one held by its walls, one the player cannot enter, and one that stays', (t) => {
  const c = city(t, [A, B, C], { walls: survey(read(A) + read(B) + read(C) + place(C, 'hole street'), 2, { 'hole street': 1 }), floors: survey(access(A) + access(B) + access(C)) })
  assert.match(c.run('walks').said, /no walls survey/)
  c.ok('walls'); c.ok('access')
  assert.match(c.ok('walls').said, /recorded already/)
  assert.match(c.run('decide').said, /2 buildings are not walked/)
  // Out of time after nothing: some are left, and what is there decides nothing.
  assert.equal(c.run('walks', '--seconds', '0').code, 3)
  assert.match(c.run('decide').said, /2 walks are left/)
  assert.equal(c.run('walks').code, 1, 'the walk into B fails')
  assert.equal(c.text('to-walk.txt'), `${A}\n${B}\n`)
  const r = c.run('decide'), said = JSON.parse(c.text('decision.json'))
  assert.equal(r.code, 3, r.said)
  assert.equal(c.text('choices.txt'), `keep ${A}\nhold ${B}\nhold ${C}\n`)
  assert.equal(c.text('routes.txt'), ROUTES[A])
  assert.equal(said.outcome, 'rebuild')
  assert.match(said.next, /select-plans.*build a release.*decide again/)
  assert.deepEqual([said.buildings, said.kept, said.walked], [3, 1, 2])
  assert.deepEqual(said.held[C], ['walls: hole street'])
  assert.match(said.held[B][0], /^walk: blocked at lobby$/)
  // One tile copy left out of the list is another input, and the earlier decision goes with it.
  writeFileSync(c.at('copies'), COPIES[A] + COPIES[B] + COPIES[C].split('\n')[0] + '\n')
  const late = c.run('decide')
  assert.equal(late.code, 1)
  assert.match(late.said, /stale.*copies/)
  for (const name of ['choices.txt', 'routes.txt', 'decision.json']) assert.ok(!existsSync(c.at('out', name)), name)
})

test('a build in which everything passes is proven as it is, from two parts of a survey', (t) => {
  const c = city(t, [A, C], { walls: survey(read(A) + read(C)), floors: survey(access(A)) })
  c.said({ 'walls 1/1': survey(read(A) + read(C)), 'access 1/2': survey(access(A)), 'access 2/2': survey(access(C, '0.5'), 2, { 'low access': 1 }) })
  c.ok('walls'); c.ok('access', '--part', '1/2')
  assert.match(c.run('decide').said, /access-1-of-2.json is not one of 1 parts/)
  c.ok('access', '--part', '2/2'); c.ok('walks')
  assert.equal(c.run('decide').code, 3)

  const one = city(t, [A], { walls: survey(read(A)), floors: survey(access(A)) })
  one.ok('walls'); one.ok('access'); one.ok('walks'); one.ok('decide')
  assert.equal(JSON.parse(one.text('decision.json')).outcome, 'proven')
  assert.equal(one.text('choices.txt'), `keep ${A}\n`)
  // The files as they lie: a changed output, log, tile or city file, and another pace or core.
  const refused = (file, change, why, ...more) => {
    const was = readFileSync(file)
    writeFileSync(file, change(was))
    const r = one.run('decide', ...more)
    writeFileSync(file, was)
    assert.equal(r.code, 1, `${why}: ${r.said}`)
    assert.match(r.said, why)
  }
  const cut = (bytes) => bytes.subarray(0, -1), other = (bytes) => Buffer.concat([bytes, Buffer.from(' ')])
  refused(one.at('out/walls-1-of-1.txt'), cut, /another output/)
  refused(one.at('out/walks/walks.jsonl'), cut, /not of these walks/)
  refused(one.at('dist/bay/kerbs.bin'), other, /kerbs.bin is not the one/)
  refused(one.at('plans.bpl1'), (b) => { const x = Buffer.from(b); x[16] ^= 1; return x }, /not the ones in this release/)
  refused(one.at('routes'), (b) => Buffer.concat([b, Buffer.from(`${B} shop\n`)]), /stale.*routes/)
  refused(one.at('copies'), (b) => Buffer.from(b.toString().replace(' 0 2470', ' 3 2470')), /stale.*copies/)
  refused(one.at('routes'), (b) => b, /the walks are stale.*pace/, '--pace', 'jog')
  refused(one.at('routes'), (b) => b, /not one this release was built with/, '--core', one.at('survey'))
  const { release } = JSON.parse(readFileSync(one.at('dist/sf/current.json')))
  refused(one.at('dist/sf/releases', release, 'tiles/0/0_1.bay'), other, /tile 0_1 is not the one/)
  refused(one.at('dist/sf/releases', release, 'manifest.json'), other, /the manifest is not release/)
  one.ok('decide')
  // Another build of the survey.
  writeFileSync(one.at('survey'), other(readFileSync(one.at('survey'))))
  assert.match(one.run('walls').said, /stale: it stood on another survey/)
})

const rows = planRows(plansOf([{ key: A }, { key: B }, { key: C }])), limits = surveyLimits()
const tiles = { '0_1': {}, '1_1': {} }
const routes = routeRows(ROUTES[A] + ROUTES[B] + ROUTES[C], rows)
const { sites } = copyRows([COPIES[A], COPIES[B] + COPIES[C]], rows, tiles, 2500)
const about = { rows, routes, sites, limits }

test('even a successful round trip in the garden is not proof that it reaches the street', (t) => {
  const c = city(t, [A], { walls: survey(yardRead(A)), floors: survey(access(A)), yards: [A] })
  writeFileSync(c.at('ways'), `${A} 1000 3940\n`)
  c.ok('walls'); c.ok('access'); c.ok('walks')
  const r = c.run('decide')
  assert.equal(r.code, 1, r.said)
  assert.match(r.said, /way to the kerb differs/)
  assert.ok(!existsSync(c.at('out/decision.json')))
})

test('an older fitter cannot vouch for the routes it used to accept', (t) => {
  const c = city(t, [A], { walls: survey(yardRead(A)), floors: survey(access(A)), yards: [A] })
  c.ok('walls'); c.ok('access'); c.ok('walks')
  writeFileSync(c.at('fit'), readFileSync(c.at('fit'), 'utf8').replace('kerb rules match', 'older kerb rules'))
  const r = c.run('decide')
  assert.equal(r.code, 1, r.said)
  assert.match(r.said, /rebuild fit_rooms/)
  assert.ok(!existsSync(c.at('out/decision.json')))
})

test('a single point can be the kerb, but only on the same public street and among the same neighbours', (t) => {
  const one = { walls: survey(yardRead(A)), floors: survey(access(A)), yards: [A], single: true }
  const c = city(t, [A], one)
  c.ok('walls'); c.ok('access'); c.ok('walks'); c.ok('decide')
  const proof = JSON.parse(c.text('decision.json')).kerbs
  assert.equal(proof.fitter, sha(readFileSync(c.at('fit'))))
  assert.equal(proof.streets, sha('STREETS 1 1\npublic 0 3820 2000 3820 48 115\n'))
  writeFileSync(join(c.root, 'tiles/0/1_1.bay'), 'bad')
  assert.match(c.run('decide').said, /tile 1_1 is not the one/)
  assert.ok(!existsSync(c.at('out/decision.json')))
  writeFileSync(join(c.root, 'tiles/0/1_1.bay'), '1_1')
  writeFileSync(join(c.root, 'roads.json'), '{}')
  assert.match(c.run('decide').said, /graph of west/)
  const d = city(t, [A], { ...one, road: 'service' })
  d.ok('walls'); d.ok('access'); d.ok('walks')
  assert.match(d.run('decide').said, /fit_rooms/)
  assert.ok(!existsSync(d.at('out/decision.json')))
})

test('a door on open ground stays only where the player came from the kerb and went back to it', (t) => {
  const clean = { walls: survey(yardRead(A) + yardRead(B)), floors: survey(access(A) + access(B)) }
  // The usual wall stands between B's approach and its door. This one is across B's garden, between the approach and the kerb.
  const c = city(t, [A, B], { ...clean, yards: [A, B], boxes: [[1500, 1700, Y, Y + 40, 3895, 3898, 7]] })
  c.ok('walls'); c.ok('access')
  assert.equal(c.run('walks').code, 1)
  assert.equal(c.run('decide').code, 3)
  const said = JSON.parse(c.text('decision.json')), kept = { 'choices.txt': `keep ${A}\nhold ${B}\n`, 'routes.txt': YARDS[A].route, 'ways.txt': YARDS[A].way }
  assert.deepEqual(said.held, { [B]: ['walk: blocked at way 1'] })
  for (const [name, text] of Object.entries(kept)) assert.equal(c.text(name), text, name)
  assert.deepEqual(said.wrote, Object.fromEntries(Object.entries(kept).map(([name, text]) => [name, sha(text)])))
  const digest = sha(YARDS[A].way + YARDS[B].way)
  for (const inputs of [said.inputs, said.walks, JSON.parse(c.text('walls-1-of-1.json')).inputs, JSON.parse(c.text('access-1-of-1.json')).inputs, JSON.parse(c.text('walks/inputs.json'))]) assert.equal(inputs.ways, digest)
  const walk = JSON.parse(c.text('walks/walks.jsonl').split('\n')[0])
  assert.ok(Math.hypot(walk.start[0] - 1020, walk.start[2] - 3880) < 2, `began at ${walk.start}`)
  // Another way, as good as the first: nothing made on the first one counts, in any step, and no output is left.
  const was = readFileSync(c.at('ways'), 'utf8')
  writeFileSync(c.at('ways'), was.replace(' 1020 3880', ' 1021 3880'))
  for (const step of ['walls', 'access', 'walks', 'decide']) { const r = c.run(step); assert.equal(r.code, 1, r.said); assert.match(r.said, /stale.*another ways/) }
  for (const name of [...Object.keys(kept), 'decision.json']) assert.ok(!existsSync(c.at('out', name)), name)
  // Nor does the walker go on with them by itself.
  const alone = spawnSync(process.execPath, ['--import', pathToFileURL(c.at('hook.mjs')).href, join(here, 'walk-buildings.mjs'), '--dist', c.at('dist'), '--core', WASM, '--routes', c.at('routes'), '--ways', c.at('ways'), '--out', c.at('out/walks')], { encoding: 'utf8' })
  assert.equal(alone.status, 2, alone.stdout + alone.stderr)
  assert.match(alone.stderr, /walks of other inputs/)
  for (const [text, why] of [[YARDS[A].way, /no way to the kerb/], ['', /no way to the kerb/], [was + YARDS[A].way, /two ways/], [was.slice(0, -1), /cut short/], [`${was}${C} 1 2 3 4\n`, /no open-yard route/], [was.replace(' 1000 3940', ' 1001 3940'), /does not start at its approach/]]) {
    writeFileSync(c.at('ways'), text)
    const r = c.run('decide')
    assert.equal(r.code, 1, r.said)
    assert.match(r.said, why)
  }
  // What stayed is the next build's input as it is.
  const next = city(t, [A], { walls: survey(yardRead(A)), floors: survey(access(A)), yards: [A] })
  writeFileSync(next.at('routes'), kept['routes.txt']); writeFileSync(next.at('ways'), kept['ways.txt'])
  next.ok('walls'); next.ok('access'); next.ok('walks'); next.ok('decide')
  assert.equal(next.text('ways.txt'), kept['ways.txt'])
})

test('the limits are the native survey\'s own', () => {
  assert.deepEqual(limits, { reach: 0.95, room: 200, storey: 2000 })
  assert.throws(() => surveyLimits(() => ''), /has no REACH/)
})

test('every fault, refusal and doubt holds its building', () => {
  const held = (kind, run) => [...readSurvey(kind, run, about).get(A)]
  assert.deepEqual(held('walls', survey(read(A))), [])
  for (const what of ['hole roof', 'blind porch', 'shut narrow']) assert.deepEqual(held('walls', survey(read(A) + place(A, what), 2, { [what]: 1 })), [`walls: ${what}`])
  assert.deepEqual(held('walls', survey(read(A, { reviews: 1 }) + place(A, 'review partly'), 3, { 'review partly': 1 })), ['walls: review partly'])
  assert.deepEqual(held('walls', survey(read(A, { missing: 2 }), 2)), ['walls: columns missing'])
  assert.deepEqual(held('walls', survey(`${A} refused copy-layout\n`, 2, { 'refused copy-layout': 1 })), ['walls: refused copy-layout'])
  assert.deepEqual(held('access', survey(access(A, '0.95'))), [])
  assert.deepEqual(held('access', survey(access(A, '0.9499'), 2, { 'low access': 1 })), ['access: low floor 0'])
  assert.deepEqual(held('access', survey(`${access(A)}${A} detached 0 200 0 0 19 9\n${A} above 1 2000 0 0 49 49\n`, 2, { detached: 1, above: 1 })), ['access: detached floor 0', 'access: above, room for a storey'])
})

test('a survey that is cut, repeated, of another form or at odds with itself is refused', () => {
  const no = (kind, run, why) => assert.throws(() => readSurvey(kind, run, about), why)
  no('walls', survey(''), /cut short/)
  no('walls', survey(yardRead(A)), /yard door.*at odds/)
  no('walls', survey(read(A).slice(0, -1)), /cut short/)
  no('walls', survey(read(A) + read(A)), /twice/)
  no('walls', survey(read(NOBODY)), /no plan/)
  no('walls', survey(read(A).replace(' reviews 0', '')), /cannot be read/)
  no('walls', survey(read(A, { floors: 2 })), /read 2 floors/)
  no('walls', survey(read(A) + place(B, 'hole roof'), 2, { 'hole roof': 1 }), /cannot be read/)
  no('walls', survey(read(A, { reviews: 1 }), 3), /not whole/)
  no('walls', survey(read(A) + place(A, 'review partly'), 3, { 'review partly': 1 }), /more reviews/)
  // Lines lost, however the rest looks.
  no('walls', survey(read(A), 2, { 'hole roof': 1 }), /do not add up/)
  no('walls', { ...survey(read(A)), said: '2 buildings, {}' }, /do not add up/)
  no('walls', { ...survey(read(A)), said: 'survey_walls: no space left' }, /did not say how it ended/)
  no('walls', survey(read(A), 2), /ended with 2/)
  no('walls', survey(read(A) + place(A, 'hole roof'), 0, { 'hole roof': 1 }), /ended with 0/)
  no('access', survey(`${A} access 1\n`), /not whole/)
  no('access', survey(access(A, '1 1')), /read 2 floors/)
  no('access', survey(access(A, 'NaN')), /cannot be read/)
  no('access', survey(access(A).replace('shell 2470', 'shell 2471')), /another roof/)
  no('access', survey(`${access(A)}${A} detached 0 199 0 0 19 9\n`, 2, { detached: 1 }), /cannot be read/)
  no('access', survey(`${access(A)}${A} above 0 2000 0 0 49 49\n`, 2, { above: 1 }), /cannot be read/)
})

test('plans, routes and copies are one list of the same buildings', () => {
  const plans = plansOf([{ key: A, core: true }, { key: B }])
  assert.deepEqual([...planRows(plans)], [[A, { floor: Y - 1, roof: Y + 59 }], [B, { floor: Y - 1, roof: Y + 59 }]])
  for (const [bytes, why] of [[plans.subarray(0, -1), /cut short/], [Buffer.concat([plans, plans]), /not one whole/], [plansOf([{ key: B }, { key: A }]), /out of order/], [plansOf([{ key: A }, { key: A }]), /twice/], [plansOf([]), /not one whole/]]) assert.throws(() => planRows(bytes), why)
  const all = ROUTES[A] + ROUTES[B] + ROUTES[C]
  for (const [text, why] of [[ROUTES[A] + ROUTES[B], /a plan and no route/], [all + ROUTES[A], /twice/], [all + routeOf(NOBODY, 5), /a route and no plan/], [all.slice(0, -1), /cut short/], [all.replace(String(Y - 1), String(Y)), /not for its plan/], [all.replace(ROUTES[A], routeOf(A, 1000, [Y - 1, Y + 59])), /not for its plan/]]) assert.throws(() => routeRows(text, rows), why)
  const copies = (text) => copyRows([text], rows, tiles, 2500), given = Object.values(COPIES).join('')
  assert.deepEqual(copies(given.replace(/.*1_1\.bay\n/, '')).sites.get(C).missing, ['1_1'])
  for (const [text, why] of [[given + COPIES[A], /repeats/], [given.replace(`${B} 1`, `${B} 0`), /repeats/], [COPIES[A], /a plan and no copy/], [given.replace(`${C} 0 2470`, `${C} 0 2471`), /two different roofs/], [given + `${A} 5 2470 x/1_1.bay\n`, /does not reach/], [given + `${A} 5 2470 x/9_9.bay\n`, /does not have/]]) assert.throws(() => copies(text), why)
})

test('a route is a street door or a yard door, and only the second has a way', () => {
  const one = new Map([[A, rows.get(A)]]), { route, way } = YARDS[A]
  assert.deepEqual(routeRows(ROUTES[A], one), routeRows(ROUTES[A], one, ''))
  assert.deepEqual(Object.keys(routeRows(ROUTES[A], one).get(A)), ['floors', 'line'])
  const yard = routeRows(route, one, way).get(A)
  assert.deepEqual([`${yard.line}\n`, `${yard.wayLine}\n`, yard.way], [route, way, [[1000, 3940], [1000, 3910], [1020, 3880]]])
  for (const [text, ways, why] of [[route, null, /give --ways/], [ROUTES[A], way, /no open-yard route/], [route + route, way, /twice/], [ROUTES[A] + route, way, /twice/], [route.replace('open-yard', 'open-court'), way, /not a route/]]) assert.throws(() => routeRows(text, one, ways), why)
})

test('an outline is in every tile it comes within eight metres of', () => {
  assert.deepEqual(tilesOf(keyOf(2580, 4000, 50, 50), 2500), ['1_1'])
  assert.deepEqual(tilesOf(keyOf(2579, 4000, 50, 50), 2500), ['0_1', '1_1'])
  assert.deepEqual(tilesOf(keyOf(2300, 4870, 119, 50), 2500), ['0_1', '0_2'])
  assert.deepEqual(tilesOf(keyOf(2300, 4870, 120, 50), 2500), ['0_1', '0_2', '1_1', '1_2'])
  assert.deepEqual(tilesOf(keyOf(-100, 10, 20, 20), 2500), ['-1_-1', '-1_0', '0_-1', '0_0'])
})

test('a walk counts only where it went to every floor and back, on these inputs, once', () => {
  const inputs = { core: 'c', release: 'r', pace: 'walk', walker: 'w', files: { a: '1' } }, up = Y + 30, two = routeRows(routeOf(A, 1000, [Y - 1, up - 1]), new Map([[A, rows.get(A)]]))
  const good = { id: A, floors: 2, climb: 30, pace: 'walk', outcome: 'passed', top: 1, returned: true, ticks: 900, lowest: 21, settled: { grounded: true }, reached: [['up', 0, Y, 100], ['up', 1, up, 400], ['down', 0, Y, 700]] }
  const logOf = (...walks) => walks.map((w) => `${JSON.stringify(w)}\n`).join('')
  const given = (log, more = {}) => ({ inputs, log, summary: { inputs, log: sha(log), left: 0, buildings: 1, walked: 1, again: [{ here: true, wentAway: true, returned: true, same: true }], ...more } })
  const verdict = (w) => readWalks(given(logOf(w)), inputs, two).get(A), no = (evidence, why) => assert.throws(() => readWalks(evidence, inputs, two), why)
  assert.equal(verdict(good), null)
  assert.equal(verdict({ ...good, lowest: 17 }), 'walk: no headroom')
  assert.equal(verdict({ ...good, outcome: 'tight', stopped: { stage: 'flight 1' } }), 'walk: tight at flight 1')
  for (const part of [{ returned: false }, { top: 0 }, { reached: good.reached.slice(0, 2) }, { reached: [['up', 0, Y, 100], ['up', 1, Y, 400], ['down', 0, Y, 700]] }, { settled: { grounded: false } }, { stopped: { stage: 'door' } }, { cheats: ['pushed'] }]) no(given(logOf({ ...good, ...part })), /did not go all the way/)
  no(given(logOf({ ...good, floors: 3 })), /not of its route/)
  no(given(logOf({ ...good, outcome: 'fine' })), /did not say/)
  no(given(logOf(good, { ...good, outcome: 'blocked', stopped: { stage: 'door' } })), /walked twice/)
  no(given(logOf({ ...good, id: NOBODY })), /no plan/)
  no(given(logOf(good), { left: 1 }), /1 walks are left/)
  no(given(logOf(good), { again: [] }), /no walk came out the same/)
  no(given(logOf(good), { log: sha('') }), /not of these walks/)
  for (const name of Object.keys(inputs)) assert.throws(() => readWalks(given(logOf(good)), { ...inputs, [name]: 'other' }, two), new RegExp(`stale.*${name}`))
})

test('a yard walk counts only from the kerb, along the whole way, and back to where it began', () => {
  const inputs = { ways: 'w', pace: 'walk' }, { route, way } = YARDS[A], one = routeRows(route, new Map([[A, rows.get(A)]]), way), street = routeRows(ROUTES[A], new Map([[A, rows.get(A)]]))
  const trod = [['in', 1, 1000.5, 3910.5, 100], ['in', 0, 1000.5, 3940.5, 200], ['out', 0, 1000.5, 3940.5, 500], ['out', 1, 1000.5, 3910.5, 600], ['out', 2, 1020.5, 3880.5, 700]]
  const good = { id: A, floors: 1, climb: 0, pace: 'walk', outcome: 'passed', top: 0, returned: true, ticks: 760, lowest: 21, start: [1020.5, Y, 3880.5], settled: { grounded: true }, reached: [['up', 0, Y, 300]], trod }
  const verdict = (w, by = one) => { const log = `${JSON.stringify(w)}\n`; return readWalks({ inputs, log, summary: { inputs, log: sha(log), left: 0, buildings: 1, walked: 1, again: [{ here: true, wentAway: true, returned: true, same: true }] } }, inputs, by).get(A) }
  const change = (n, i, v) => trod.map((step, at) => (at === n ? step.with(i, v) : step))
  assert.equal(verdict(good), null)
  // The walk that was there before: put down on the approach, and back to it.
  const { trod: _, ...garden } = good
  for (const w of [garden, { ...good, start: [1000.5, Y, 3940.5] }, { ...good, trod: [] }, { ...good, trod: trod.slice(0, -1) }, { ...good, trod: trod.slice(1) }, { ...good, trod: trod.toReversed() }, { ...good, trod: change(0, 2, 1010) }, { ...good, trod: change(4, 3, 3890) }, { ...good, trod: change(1, 4, 301) }, { ...good, trod: change(2, 4, 299) }, { ...good, trod: change(4, 4, 761) }]) assert.throws(() => verdict(w), /did not go from the kerb and back to it/, JSON.stringify(w))
  assert.equal(verdict(garden, street), null)
  assert.throws(() => verdict(good, street), /which its route does not/)
})

test('walk partitioning is reproducible, balanced by floors, contiguous in route order, and supports fewer due keys than parts', () => {
  assert.deepEqual(parsePart('1/1'), [1, 1])
  assert.deepEqual(parsePart('2/4'), [2, 4])
  assert.deepEqual(parsePart('10/12'), [10, 12])
  for (const bad of ['', '0/2', '3/2', '1/0', '01/2', '1/02', '1/2/3', 'a/b', '-1/2']) assert.throws(() => parsePart(bad), /part/)

  // Routes intentionally out of key order, with heterogeneous floor counts including tall towers.
  const keys = [0, 1, 2, 3, 4, 5].map((i) => keyOf(1000 + i * 200, 4000, 100, 100))
  const routeOrder = [keys[4], keys[1], keys[5], keys[0], keys[3], keys[2]]
  const floorCounts = new Map([[keys[4], 10], [keys[1], 1], [keys[5], 1], [keys[0], 1], [keys[3], 1], [keys[2], 10]])
  const fakeRoutes = new Map(routeOrder.map((k) => [k, { floors: Array.from({ length: floorCounts.get(k) }, (_, n) => Y - 1 + n * 30) }]))
  const parts = walkPartitions(keys, fakeRoutes, 3)
  assert.deepEqual(parts, walkPartitions([...keys].reverse(), fakeRoutes, 3), 'reproducible regardless of due input order')
  assert.deepEqual(parts.flat(), routeOrder, 'exact contiguous route order preserved with no overlap or omission')
  assert.deepEqual(parts.map((p) => p.reduce((s, k) => s + floorCounts.get(k), 0)), [10, 4, 10], 'optimal min-max floor balance')

  // Fewer due keys than parts: trailing parts are empty without phantom entries.
  assert.deepEqual(walkPartitions([keys[2], keys[4]], fakeRoutes, 4), [[keys[4]], [keys[2]], [], []])
  assert.deepEqual(walkPartitions([], fakeRoutes, 3), [[], [], []])
  assert.deepEqual(walkPartitions(keys, fakeRoutes, 1), [routeOrder])
  assert.throws(() => walkPartitions(keys, fakeRoutes, 0), /part/)
  assert.throws(() => walkPartitions([NOBODY], fakeRoutes, 2), /no route/)
})

test('count the walk folders before allocating or checking the claimed parts', t => {
  const c = city(t, [A], { walls: survey(read(A)), floors: survey(access(A)) })
  c.ok('walls')
  c.ok('access')
  // This incomplete plan might name any number of parts. There are none on disk.
  writeFileSync(c.at('out/walks-parts.json'), JSON.stringify({ version: 1, of: 3 }))
  const result = c.run('decide')
  assert.equal(result.code, 1, result.said)
  assert.match(result.said, /parts of the walks are missing/)
  assert.ok(!existsSync(c.at('out/decision.json')))
})

test('sharded walks match unsharded decisions across failing visits, yards, reload proofs, resumption, and empty trailing parts', (t) => {
  const pair = (keys, spec) => {
    const c = city(t, keys, spec)
    const inDir = (dir) => ({
      run: (step, ...more) => c.run(step, '--out', c.at(dir), ...more),
      ok: (step, ...more) => c.ok(step, '--out', c.at(dir), ...more),
      text: (name) => readFileSync(c.at(dir, name), 'utf8'),
      at: (...names) => c.at(dir, ...names),
    })
    return [inDir('out-unsplit'), inDir('out-split')]
  }

  // 1. Standard city with one held by walls (C), one passing walk (A), one failing walk (B) in its own failing-only shard (2/2).
  const [unsplit, split] = pair([A, B, C], { walls: survey(read(A) + read(B) + read(C) + place(C, 'hole street'), 2, { 'hole street': 1 }), floors: survey(access(A) + access(B) + access(C)) })
  unsplit.ok('walls'); unsplit.ok('access')
  assert.equal(unsplit.run('walks').code, 1)
  assert.equal(unsplit.run('decide').code, 3)

  split.ok('walls'); split.ok('access')
  // Interrupted shard 1/2 cannot decide even once shard 2/2 finishes, then resumes cleanly.
  assert.equal(split.run('walks', '--part', '1/2', '--seconds', '0').code, 3)
  assert.match(split.run('decide').said, /parts of the walks are missing/)
  // Shard 2/2 holds only the failing walk B: exits 1, still passes reload proof.
  assert.equal(split.run('walks', '--part', '2/2').code, 1)
  assert.match(split.run('decide').said, /1 walks are left in walks-1-of-2/)
  assert.equal(split.run('walks', '--part', '1/2').code, 0)
  assert.equal(split.run('decide').code, 3)
  assert.deepEqual(JSON.parse(split.text('decision.json')), JSON.parse(unsplit.text('decision.json')))
  for (const name of ['choices.txt', 'routes.txt']) assert.equal(split.text(name), unsplit.text(name), name)

  // Unsharded folder also refuses --part walks.
  assert.equal(unsplit.run('walks', '--part', '1/2').code, 1)

  // 2. Yard doors with --ways and --fitter: split and unsplit produce identical outputs and kerbs proof.
  const [yUnsplit, ySplit] = pair([A, B], { walls: survey(yardRead(A) + yardRead(B)), floors: survey(access(A) + access(B)), yards: [A, B], boxes: [[1500, 1700, Y, Y + 40, 3895, 3898, 7]] })
  yUnsplit.ok('walls'); yUnsplit.ok('access'); assert.equal(yUnsplit.run('walks').code, 1); assert.equal(yUnsplit.run('decide').code, 3)
  ySplit.ok('walls'); ySplit.ok('access')
  ySplit.ok('walks', '--part', '1/2')
  assert.equal(ySplit.run('walks', '--part', '2/2').code, 1)
  assert.equal(ySplit.run('decide').code, 3)
  assert.deepEqual(JSON.parse(ySplit.text('decision.json')), JSON.parse(yUnsplit.text('decision.json')))
  for (const name of ['choices.txt', 'routes.txt', 'ways.txt']) assert.equal(ySplit.text(name), yUnsplit.text(name), name)

  // 3. Fewer due keys than OF: 1 due passing key across 3 parts -> parts 2/3 and 3/3 record only part.json (no phantom walks).
  const [pUnsplit, pSplit] = pair([A], { walls: survey(read(A)), floors: survey(access(A)) })
  pUnsplit.ok('walls'); pUnsplit.ok('access'); pUnsplit.ok('walks'); pUnsplit.ok('decide')
  pSplit.ok('walls'); pSplit.ok('access')
  pSplit.ok('walks', '--part', '1/3')
  pSplit.ok('walks', '--part', '2/3')
  // Empty part is idempotent on re-run and creates no phantom walk log or summary.
  pSplit.ok('walks', '--part', '2/3')
  assert.deepEqual(readdirSync(pSplit.at('walks-2-of-3')), ['part.json'])
  assert.match(pSplit.run('decide').said, /parts of the walks are missing/)
  pSplit.ok('walks', '--part', '3/3')
  assert.deepEqual(readdirSync(pSplit.at('walks-3-of-3')), ['part.json'])
  pSplit.ok('decide')
  assert.deepEqual(JSON.parse(pSplit.text('decision.json')), JSON.parse(pUnsplit.text('decision.json')))
  assert.equal(pSplit.text('choices.txt'), pUnsplit.text('choices.txt'))

  // 4. Only failing due key across 2 parts (1 failing-only shard + 1 empty shard) -> outcome 'nothing', identical to unsplit.
  const [fUnsplit, fSplit] = pair([B], { walls: survey(read(B)), floors: survey(access(B)) })
  fUnsplit.ok('walls'); fUnsplit.ok('access'); assert.equal(fUnsplit.run('walks').code, 1); assert.equal(fUnsplit.run('decide').code, 3)
  fSplit.ok('walls'); fSplit.ok('access')
  assert.equal(fSplit.run('walks', '--part', '1/2').code, 1)
  fSplit.ok('walks', '--part', '2/2')
  assert.equal(fSplit.run('decide').code, 3)
  assert.deepEqual(JSON.parse(fSplit.text('decision.json')), JSON.parse(fUnsplit.text('decision.json')))
  assert.equal(JSON.parse(fSplit.text('decision.json')).outcome, 'nothing')

  // 5. All buildings already held by surveys: --part writes no shard folder, and stray walk evidence is refused.
  const heldAll = city(t, [A], { walls: survey(read(A) + place(A, 'hole street'), 2, { 'hole street': 1 }), floors: survey(access(A)) })
  heldAll.ok('walls'); heldAll.ok('access')
  assert.match(heldAll.ok('walks', '--part', '1/2').said, /nothing to walk/)
  assert.ok(!existsSync(heldAll.at('out/walks-1-of-2')))
  assert.equal(heldAll.run('decide').code, 3)
  mkdirSync(heldAll.at('out/walks-1-of-2'))
  assert.match(heldAll.run('decide').said, /every building is held already/)

  // 6. Explicit --part 1/1 matches unsharded too, and a multi-building shard resumes after partial walks and catches a skipped building.
  const [mUnsplit, mSplit] = pair([A, B, C], {
    walls: survey(read(A) + read(B) + read(C)),
    floors: survey(access(A) + access(B) + access(C)),
    boxes: [[2280, 2480, Y - 3, Y, 3800, 4200, 6]],
  })
  mUnsplit.ok('walls'); mUnsplit.ok('access')
  assert.equal(mUnsplit.run('walks').code, 1)
  assert.equal(mUnsplit.run('decide').code, 3)
  mSplit.ok('walls'); mSplit.ok('access')
  assert.equal(mSplit.run('walks', '--part', '1/2').code, 1)
  mSplit.ok('walks', '--part', '2/2')
  assert.equal(mSplit.run('decide').code, 3)
  assert.deepEqual(JSON.parse(mSplit.text('decision.json')), JSON.parse(mUnsplit.text('decision.json')))
  // Dropping one building from the 2-building shard (and recomputing its summary to look complete) is refused as skipped.
  const fullLog = readFileSync(mSplit.at('walks-1-of-2/walks.jsonl'), 'utf8')
  const firstOnly = `${fullLog.split('\n')[0]}\n`, firstWalk = JSON.parse(firstOnly)
  const fullSum = JSON.parse(readFileSync(mSplit.at('walks-1-of-2/summary.json'), 'utf8'))
  writeFileSync(mSplit.at('walks-1-of-2/walks.jsonl'), firstOnly)
  writeFileSync(mSplit.at('walks-1-of-2/summary.json'), JSON.stringify({ ...fullSum, log: sha(firstOnly), buildings: 1, walked: 1, left: 0, outcomes: { passed: 1 }, ticks: firstWalk.ticks, stopped: [] }))
  const skipped = mSplit.run('decide')
  assert.equal(skipped.code, 1)
  assert.match(skipped.said, /is not walked in walks-1-of-2/)
  assert.ok(!existsSync(mSplit.at('decision.json')))
  // Resuming over that forged summary (claiming buildings: 1 instead of 2) is refused; resuming over a genuine partial summary succeeds.
  assert.equal(mSplit.run('walks', '--part', '1/2').code, 1)
  writeFileSync(mSplit.at('walks-1-of-2/summary.json'), JSON.stringify({ ...fullSum, log: sha(firstOnly), buildings: 2, walked: 1, left: 1, again: [] }))
  assert.equal(mSplit.run('walks', '--part', '1/2').code, 1)
  assert.equal(mSplit.run('decide').code, 3)
  assert.deepEqual(JSON.parse(mSplit.text('decision.json')), JSON.parse(mUnsplit.text('decision.json')))

  const [oneUnsplit, onePart] = pair([A], { walls: survey(read(A)), floors: survey(access(A)) })
  oneUnsplit.ok('walls'); oneUnsplit.ok('access'); oneUnsplit.ok('walks'); oneUnsplit.ok('decide')
  onePart.ok('walls'); onePart.ok('access'); onePart.ok('walks', '--part', '1/1'); onePart.ok('decide')
  assert.deepEqual(JSON.parse(onePart.text('decision.json')), JSON.parse(oneUnsplit.text('decision.json')))
})

test('decide refuses missing, mixed, incomplete, tampered, overlapping, duplicated, wrongly assigned or stale walk parts', (t) => {
  const c = city(t, [A, B], { walls: survey(read(A) + read(B)), floors: survey(access(A) + access(B)) })
  c.ok('walls'); c.ok('access')
  c.ok('walks', '--part', '1/2')
  assert.equal(c.run('walks', '--part', '2/2').code, 1)
  assert.equal(c.run('decide').code, 3)

  const checkRefused = (why, ...more) => {
    const r = c.run('decide', ...more)
    assert.equal(r.code, 1, `${why}: ${r.said}`)
    assert.match(r.said, why)
    for (const name of ['choices.txt', 'routes.txt', 'ways.txt', 'decision.json']) assert.ok(!existsSync(c.at('out', name)), name)
  }
  const mutateFile = (rel, change, why, ...more) => {
    const file = c.at('out', rel), was = readFileSync(file)
    writeFileSync(file, change(was))
    try { checkRefused(why, ...more) } finally { writeFileSync(file, was) }
  }

  // --part rejected on decide, and mixing unsharded/other-OF rejected on walks.
  checkRefused(/omit --part/, '--part', '1/2')
  assert.equal(c.run('walks').code, 1)
  assert.equal(c.run('walks', '--part', '1/3').code, 1)

  // Missing shard.
  renameSync(c.at('out/walks-2-of-2'), c.at('out/hidden-2'))
  try { checkRefused(/missing|not one of/) } finally { renameSync(c.at('out/hidden-2'), c.at('out/walks-2-of-2')) }

  // Stray walk entry and mixed unsharded + sharded.
  mkdirSync(c.at('out/walks-stray'))
  try { checkRefused(/unexpected walk/) } finally { rmSync(c.at('out/walks-stray'), { recursive: true }) }
  mkdirSync(c.at('out/walks'))
  try { checkRefused(/both unsharded/) } finally { rmSync(c.at('out/walks'), { recursive: true }) }
  mkdirSync(c.at('out/walks-1-of-3'))
  try { checkRefused(/not one of|mismatched|parts/) } finally { rmSync(c.at('out/walks-1-of-3'), { recursive: true }) }

  // Incomplete shard (left > 0) and missing summary.json.
  mutateFile('walks-1-of-2/summary.json', (b) => JSON.stringify({ ...JSON.parse(b), left: 1, walked: 0 }), /1 walks are left/)
  renameSync(c.at('out/walks-1-of-2/summary.json'), c.at('summary.bak'))
  try { checkRefused(/incomplete|not walked/) } finally { renameSync(c.at('summary.bak'), c.at('out/walks-1-of-2/summary.json')) }

  // Failed reload proof and cross-shard forged reload proof (using part 1's id inside part 2's summary).
  mutateFile('walks-1-of-2/summary.json', (b) => JSON.stringify({ ...JSON.parse(b), again: [] }), /no walk came out the same/)
  mutateFile('walks-2-of-2/summary.json', (b) => {
    const s = JSON.parse(b)
    return JSON.stringify({ ...s, again: [{ ...s.again[0], same: false }] })
  }, /no walk came out the same/)
  mutateFile('walks-2-of-2/summary.json', (b) => {
    const s = JSON.parse(b)
    return JSON.stringify({ ...s, again: [{ ...s.again[0], id: A }] })
  }, /reload proof|does not belong|came out the same/)

  // Changed / cut log.
  mutateFile('walks-1-of-2/walks.jsonl', (b) => b.subarray(0, -1), /not of these walks/)

  // Overlapping / duplicated building across shards (copy A's walk into part 2 with recomputed summary).
  const walkA = readFileSync(c.at('out/walks-1-of-2/walks.jsonl'), 'utf8')
  const walkB = readFileSync(c.at('out/walks-2-of-2/walks.jsonl'), 'utf8')
  const sumB = JSON.parse(readFileSync(c.at('out/walks-2-of-2/summary.json'), 'utf8'))
  writeFileSync(c.at('out/walks-2-of-2/walks.jsonl'), walkB + walkA)
  writeFileSync(c.at('out/walks-2-of-2/summary.json'), JSON.stringify({ ...sumB, log: sha(walkB + walkA), buildings: 2, walked: 2, left: 0 }))
  try { checkRefused(/does not belong|two walk parts/) } finally {
    writeFileSync(c.at('out/walks-2-of-2/walks.jsonl'), walkB)
    writeFileSync(c.at('out/walks-2-of-2/summary.json'), JSON.stringify(sumB, null, 2) + '\n')
  }

  // Wrongly assigned shard (swap walks-1-of-2 and walks-2-of-2, and also test forged part.json pointing to the wrong key).
  renameSync(c.at('out/walks-1-of-2'), c.at('out/swap-tmp'))
  renameSync(c.at('out/walks-2-of-2'), c.at('out/walks-1-of-2'))
  renameSync(c.at('out/swap-tmp'), c.at('out/walks-2-of-2'))
  try { checkRefused(/not part 1 of 2|assigned/) } finally {
    renameSync(c.at('out/walks-1-of-2'), c.at('out/swap-tmp'))
    renameSync(c.at('out/walks-2-of-2'), c.at('out/walks-1-of-2'))
    renameSync(c.at('out/swap-tmp'), c.at('out/walks-2-of-2'))
  }
  // Put part 1's walk into part 2 with part 2's summary recomputed (wrongly assigned evidence even with valid part.json).
  writeFileSync(c.at('out/walks-2-of-2/walks.jsonl'), walkA)
  writeFileSync(c.at('out/walks-2-of-2/summary.json'), JSON.stringify({ ...sumB, log: sha(walkA), again: [{ id: A, here: true, wentAway: true, returned: true, same: true }] }))
  try { checkRefused(/does not belong/) } finally {
    writeFileSync(c.at('out/walks-2-of-2/walks.jsonl'), walkB)
    writeFileSync(c.at('out/walks-2-of-2/summary.json'), JSON.stringify(sumB, null, 2) + '\n')
  }

  // Stale walker / pace / due list / city input in one shard.
  mutateFile('walks-2-of-2/part.json', (b) => JSON.stringify({ ...JSON.parse(b), due: sha('other') }), /due list|assigned/)
  mutateFile('walks-2-of-2/part.json', (b) => { const p = JSON.parse(b); p.inputs.walker = sha('other'); return JSON.stringify(p) }, /stale.*walker/)
  mutateFile('walks-2-of-2/part.json', (b) => { const p = JSON.parse(b); p.city.copies = sha('other'); return JSON.stringify(p) }, /stale.*copies/)
  checkRefused(/stale.*pace/, '--pace', 'jog')
  assert.equal(c.run('decide').code, 3, 'clean state still decides after temporary mutations')

  // Phantom evidence dropped into an empty shard is refused.
  const empty = city(t, [A], { walls: survey(read(A)), floors: survey(access(A)) })
  empty.ok('walls'); empty.ok('access')
  empty.ok('walks', '--part', '1/2'); empty.ok('walks', '--part', '2/2'); empty.ok('decide')
  writeFileSync(empty.at('out/walks-2-of-2/walks.jsonl'), walkA)
  const phantom = empty.run('decide')
  assert.equal(phantom.code, 1)
  assert.match(phantom.said, /unexpected files|empty part/)
  assert.ok(!existsSync(empty.at('out/decision.json')))

  // Disguising shard 1/2 as unsharded `walks` (with part.json retained) is refused by both decide and walks.
  rmSync(empty.at('out/walks-2-of-2'), { recursive: true, force: true })
  rmSync(empty.at('out/walks-parts.json'), { force: true })
  renameSync(empty.at('out/walks-1-of-2'), empty.at('out/walks'))
  const disguised = empty.run('decide')
  assert.equal(disguised.code, 1)
  assert.match(disguised.said, /unexpected file part\.json|sharded/)
  assert.ok(!existsSync(empty.at('out/decision.json')))
  assert.equal(empty.run('walks').code, 1)

  // Non-boolean reload proof flags (e.g. same: "false") are refused.
  mutateFile('walks-1-of-2/summary.json', (b) => {
    const s = JSON.parse(b)
    return JSON.stringify({ ...s, again: [{ ...s.again[0], same: 'false' }] })
  }, /no walk came out the same/)

  // Contradictory summary outcomes and altered/stripped summary.stopped failure details are refused.
  mutateFile('walks-1-of-2/summary.json', (b) => JSON.stringify({ ...JSON.parse(b), outcomes: { blocked: 1 } }), /disagrees with the log/)
  mutateFile('walks-2-of-2/summary.json', (b) => {
    const s = JSON.parse(b)
    return JSON.stringify({ ...s, stopped: [{ ...s.stopped[0], stage: 'door' }] })
  }, /disagrees with the log failures/)
  mutateFile('walks-2-of-2/summary.json', (b) => {
    const s = JSON.parse(b)
    return JSON.stringify({ ...s, stopped: [{ id: s.stopped[0].id, outcome: s.stopped[0].outcome }] })
  }, /disagrees with the log failures/)

  // Extra whitespace in a route line (which openPlans accepts) still passes both unsharded and sharded decide.
  const spaced = city(t, [A], { walls: survey(read(A)), floors: survey(access(A)) })
  writeFileSync(spaced.at('routes'), readFileSync(spaced.at('routes'), 'utf8').replace(' open 0 ', ' open 0  '))
  spaced.ok('walls'); spaced.ok('access')
  spaced.ok('walks', '--part', '1/1')
  spaced.ok('decide')
})

test('reload prefix, recorded reload count, pre-resume summary verification, and crash recovery', (t) => {
  const c = city(t, [A, B, C], {
    walls: survey(read(A) + read(B) + read(C)),
    floors: survey(access(A) + access(B) + access(C)),
    boxes: [[2280, 2480, Y - 3, Y, 3800, 4200, 6]],
  })
  c.ok('walls'); c.ok('access')

  // Orphan temp file left by SIGKILL before part.json rename does not wedge the shard.
  mkdirSync(c.at('out/walks-1-of-2'), { recursive: true })
  writeFileSync(c.at('out/walks-1-of-2/part.json.99999.tmp'), '{"partial":')
  assert.equal(c.run('walks', '--part', '1/2', '--again', '2').code, 1)
  c.ok('walks', '--part', '2/2', '--again', '2')
  assert.equal(c.run('decide').code, 3)

  // Dropping the first building's reload proof (retaining only the second) or reducing the recorded reload count is refused.
  const sum1At = c.at('out/walks-1-of-2/summary.json'), sum1Was = readFileSync(sum1At, 'utf8'), sum1 = JSON.parse(sum1Was)
  assert.deepEqual(sum1.again.map((a) => a.id), [A, B])
  for (const [again, why] of [
    [[sum1.again[1]], /reload proof|expected/],
    [[sum1.again[0]], /reload proof|expected/],
    [[{ ...sum1.again[0], here: 'true' }, sum1.again[1]], /no walk came out the same/],
  ]) {
    writeFileSync(sum1At, JSON.stringify({ ...sum1, again }))
    const r = c.run('decide')
    writeFileSync(sum1At, sum1Was)
    assert.equal(r.code, 1, r.said)
    assert.match(r.said, why)
    assert.ok(!existsSync(c.at('out/decision.json')))
  }
  assert.equal(c.run('decide', '--again', '3').code, 1)
  assert.equal(c.run('decide', '--again', '2').code, 3)
  // Mismatched --again across shards is refused.
  const part2At = c.at('out/walks-2-of-2/part.json'), part2Was = readFileSync(part2At, 'utf8')
  writeFileSync(part2At, JSON.stringify({ ...JSON.parse(part2Was), again: 1 }))
  assert.match(c.run('decide').said, /recorded again=1, expected 2/)
  writeFileSync(part2At, part2Was)

  // Tampering with a previously summarized walk before resuming is refused instead of silently re-hashed.
  const log1At = c.at('out/walks-1-of-2/walks.jsonl'), log1Was = readFileSync(log1At, 'utf8')
  const [lineA, lineB] = log1Was.trim().split('\n')
  const partialLog = `${lineA}\n`
  writeFileSync(log1At, partialLog)
  writeFileSync(sum1At, JSON.stringify({ ...sum1, log: sha(partialLog), walked: 1, left: 1, again: [] }))
  // Mutate the summarized walk record (e.g. ticks) and try to resume -> refused!
  writeFileSync(log1At, `${JSON.stringify({ ...JSON.parse(lineA), ticks: JSON.parse(lineA).ticks + 1 })}\n`)
  const tampered = c.run('walks', '--part', '1/2', '--again', '2')
  assert.equal(tampered.code, 1)
  assert.match(tampered.said, /previous summary/)

  // A torn trailing JSONL fragment after a valid summarized prefix is refused by decide, trimmed on resume, and completes cleanly.
  writeFileSync(log1At, `${partialLog}{"id":"${B}","outcome":"bloc`)
  assert.equal(c.run('decide').code, 1)
  assert.equal(c.run('walks', '--part', '1/2', '--again', '2').code, 1)
  assert.equal(c.run('decide', '--again', '2').code, 3)
  assert.deepEqual(readFileSync(log1At, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id), [A, B])
  assert.ok(lineB.length > 0)

  // Orphan atomic-write temp files for inputs.json / summary.json are refused by decide and cleaned up on resume.
  writeFileSync(c.at('out/walks-1-of-2/inputs.json.99999.tmp'), '{"cut":')
  writeFileSync(c.at('out/walks-1-of-2/summary.json.99999.tmp'), '{"cut":')
  assert.equal(c.run('decide', '--again', '2').code, 1)
  assert.equal(c.run('walks', '--part', '1/2', '--again', '2').code, 1)
  assert.equal(c.run('decide', '--again', '2').code, 3)

  // Non-boolean returned / settled.grounded flags are refused even with a recomputed record proof and log hash.
  const passA = JSON.parse(lineA), inputs1 = JSON.parse(readFileSync(c.at('out/walks-1-of-2/inputs.json'), 'utf8'))
  for (const bad of [{ ...passA, returned: 'false' }, { ...passA, settled: { grounded: 'false' } }]) {
    const forgedLog = `${JSON.stringify({ ...bad, proof: recordDigest(inputs1, bad) })}\n${lineB}\n`
    const curSum = readFileSync(sum1At, 'utf8')
    writeFileSync(log1At, forgedLog)
    writeFileSync(sum1At, JSON.stringify({ ...JSON.parse(curSum), log: sha(forgedLog) }))
    const r = c.run('decide', '--again', '2')
    writeFileSync(log1At, `${lineA}\n${lineB}\n`)
    writeFileSync(sum1At, curSum)
    assert.equal(r.code, 1, r.said)
    assert.match(r.said, /did not go all the way/)
  }

  // --again 0 is rejected before creating sharded evidence so a shard is never stranded.
  const zeroAgain = city(t, [A], { walls: survey(read(A)), floors: survey(access(A)) })
  zeroAgain.ok('walls'); zeroAgain.ok('access')
  const z = zeroAgain.run('walks', '--part', '1/2', '--again', '0')
  assert.equal(z.code, 1)
  assert.match(z.said, /--again must be at least 1/)
  assert.ok(!existsSync(zeroAgain.at('out/walks-1-of-2')))

  // Unsummarized walk records copied from another route list or release after --seconds 0 are refused on resume and decide.
  const alt = city(t, [A, B, C], {
    walls: survey(read(A) + read(B) + read(C)),
    floors: survey(access(A) + access(B) + access(C)),
    boxes: [[2280, 2480, Y - 3, Y, 3800, 4200, 6]],
    road: 'tertiary',
  })
  // Remove the wall blocking B in alt's street so alt produces passing walks for A and B on a different release.
  writeFileSync(alt.at('street.mjs'), readFileSync(alt.at('street.mjs'), 'utf8').replace('[1500, 1700, 2400, 2440, 3970, 3973, 7], ', ''))
  alt.ok('walls'); alt.ok('access')
  alt.ok('walks', '--part', '1/2')
  const foreignLog = readFileSync(alt.at('out/walks-1-of-2/walks.jsonl'), 'utf8')
  const fresh = city(t, [A, B, C], {
    walls: survey(read(A) + read(B) + read(C)),
    floors: survey(access(A) + access(B) + access(C)),
    boxes: [[2280, 2480, Y - 3, Y, 3800, 4200, 6]],
  })
  fresh.ok('walls'); fresh.ok('access')
  assert.equal(fresh.run('walks', '--part', '1/2', '--seconds', '0').code, 3)
  writeFileSync(fresh.at('out/walks-1-of-2/walks.jsonl'), foreignLog)
  const injected = fresh.run('walks', '--part', '1/2')
  assert.equal(injected.code, 1, injected.said)
  assert.match(injected.said, /other inputs|stale/)

  // Copying A's genuine record with only id changed to B after --seconds 0 is refused on resume (both raw and with recomputed proof).
  const sameRelease = city(t, [A, B, C], {
    walls: survey(read(A) + read(B) + read(C)),
    floors: survey(access(A) + access(B) + access(C)),
    boxes: [[2280, 2480, Y - 3, Y, 3800, 4200, 6]],
  })
  sameRelease.ok('walls'); sameRelease.ok('access')
  assert.equal(sameRelease.run('walks', '--part', '1/2').code, 1)
  const genuineA = JSON.parse(readFileSync(sameRelease.at('out/walks-1-of-2/walks.jsonl'), 'utf8').split('\n')[0])
  const sameInputs = JSON.parse(readFileSync(sameRelease.at('out/walks-1-of-2/inputs.json'), 'utf8'))
  rmSync(sameRelease.at('out/walks-1-of-2'), { recursive: true, force: true })
  assert.equal(sameRelease.run('walks', '--part', '1/2', '--seconds', '0').code, 3)
  writeFileSync(sameRelease.at('out/walks-1-of-2/walks.jsonl'), `${JSON.stringify(genuineA)}\n${JSON.stringify({ ...genuineA, id: B })}\n`)
  const cloned = sameRelease.run('walks', '--part', '1/2')
  assert.equal(cloned.code, 1, cloned.said)
  assert.match(cloned.said, /other inputs/)
  const reproved = { ...genuineA, id: B, proof: recordDigest(sameInputs, { ...genuineA, id: B }) }
  writeFileSync(sameRelease.at('out/walks-1-of-2/walks.jsonl'), `${JSON.stringify(genuineA)}\n${JSON.stringify(reproved)}\n`)
  const clonedReproved = sameRelease.run('walks', '--part', '1/2')
  assert.equal(clonedReproved.code, 1, clonedReproved.said)
  assert.match(clonedReproved.said, /did not go all the way/)
  // Changing both id AND start to B while leaving settled.feet at A's landing (even with recomputed proof) is still refused.
  const clonedStart = { ...genuineA, id: B, start: [1600.5, Y, 3940.5] }
  const clonedStartProved = { ...clonedStart, proof: recordDigest(sameInputs, clonedStart) }
  writeFileSync(sameRelease.at('out/walks-1-of-2/walks.jsonl'), `${JSON.stringify(genuineA)}\n${JSON.stringify(clonedStartProved)}\n`)
  const clonedStartRes = sameRelease.run('walks', '--part', '1/2')
  assert.equal(clonedStartRes.code, 1, clonedStartRes.said)
  assert.match(clonedStartRes.said, /did not go all the way/)

  // Malformed landing ticks (string "0.5", reversed string ticks) and wrong settled floor height are refused even with recomputed proof.
  for (const bad of [
    { ...passA, reached: [['up', 0, Y, '0.5']] },
    { ...passA, settled: { ...passA.settled, feet: [passA.settled.feet[0], Y + 10, passA.settled.feet[2]] } },
  ]) {
    const forged = { ...bad, proof: recordDigest(inputs1, bad) }
    const forgedLog = `${JSON.stringify(forged)}\n${lineB}\n`
    const curSum = readFileSync(sum1At, 'utf8')
    writeFileSync(log1At, forgedLog)
    writeFileSync(sum1At, JSON.stringify({ ...JSON.parse(curSum), log: sha(forgedLog) }))
    const r = c.run('decide', '--again', '2')
    writeFileSync(log1At, `${lineA}\n${lineB}\n`)
    writeFileSync(sum1At, curSum)
    assert.equal(r.code, 1, r.said)
    assert.match(r.said, /did not go all the way/)
  }
  // Reversed string ticks in readWalks unit check (multi-floor).
  const unitInputs = { core: 'c', release: 'r', pace: 'walk', walker: 'w' }, up = Y + 30
  const twoFloor = routeRows(routeOf(A, 1000, [Y - 1, up - 1]), new Map([[A, rows.get(A)]]))
  const strTick = { id: A, floors: 2, climb: 30, pace: 'walk', outcome: 'passed', top: 1, returned: true, ticks: 900, lowest: 21, settled: { grounded: true, feet: [1000.5, up, 4010.5] }, reached: [['up', 0, Y, '100'], ['up', 1, up, '2'], ['down', 0, Y, '3']] }
  const strLog = `${JSON.stringify(strTick)}\n`
  assert.throws(() => readWalks({ inputs: unitInputs, log: strLog, summary: { inputs: unitInputs, log: sha(strLog), left: 0, buildings: 1, walked: 1, again: [{ here: true, wentAway: true, returned: true, same: true }] } }, unitInputs, twoFloor), /did not go all the way/)

  // Invalid --pace (including inherited prototype names like constructor) and mismatched sibling --again fail before creating a shard directory.
  const opts = city(t, [A, B], { walls: survey(read(A) + read(B)), floors: survey(access(A) + access(B)) })
  opts.ok('walls'); opts.ok('access')
  for (const badPace of ['wakl', 'constructor', 'toString']) {
    assert.match(opts.run('walks', '--part', '1/2', '--pace', badPace).said, new RegExp(`no pace ${badPace}`))
    assert.ok(!existsSync(opts.at('out/walks-1-of-2')), badPace)
    assert.ok(!existsSync(opts.at('out/walks-parts.json')), badPace)
  }
  opts.ok('walks', '--part', '1/2', '--again', '2')
  assert.ok(existsSync(opts.at('out/walks-parts.json')))
  assert.match(opts.run('walks', '--part', '2/2').said, /already used --again 2/)
  assert.ok(!existsSync(opts.at('out/walks-2-of-2')))
  assert.equal(opts.run('walks', '--part', '2/2', '--again', '2').code, 1)
  assert.equal(opts.run('decide', '--again', '2').code, 3)

  // Missing shared walks-parts.json is refused by decide.
  renameSync(opts.at('out/walks-parts.json'), opts.at('plan.bak'))
  try {
    const noPlan = opts.run('decide', '--again', '2')
    assert.equal(noPlan.code, 1, noPlan.said)
    assert.match(noPlan.said, /walks-parts\.json/)
  } finally {
    renameSync(opts.at('plan.bak'), opts.at('out/walks-parts.json'))
  }

  // Crash before linkSync (dead PID AND reused live PID) and crash after linkSync (hard link surviving into PID reuse) recover without corrupting walks-parts.json.
  writeFileSync(opts.at('out/walks-parts.json.999999.0123456789abcdef.tmp'), '{"partial":')
  const preLinkReused = opts.at(`out/walks-parts.json.${process.pid}.1111222233334444.tmp`)
  writeFileSync(preLinkReused, '{"partial":')
  const postLinkTmp = opts.at(`out/walks-parts.json.${process.pid}.fedcba9876543210.tmp`)
  linkSync(opts.at('out/walks-parts.json'), postLinkTmp)
  const planBefore = readFileSync(opts.at('out/walks-parts.json'), 'utf8')
  // Incompatible retry must be rejected without modifying the published walks-parts.json through any hard link.
  assert.match(opts.run('walks', '--part', '2/2', '--again', '3').said, /already used --again 2/)
  assert.equal(readFileSync(opts.at('out/walks-parts.json'), 'utf8'), planBefore)
  assert.equal(opts.run('decide', '--again', '2').code, 3)
  assert.ok(!existsSync(postLinkTmp))
  rmSync(preLinkReused, { force: true })
  // Symlinks matching PLAN_TEMP (dangling or pointing to a regular file) are refused by decide.
  for (const [label, target] of [['dangling', opts.at('nonexistent')], ['file', opts.at('out/walks-parts.json')]]) {
    const sym = opts.at(`out/walks-parts.json.${process.pid}.aaaa5555bbbb6666.tmp`)
    symlinkSync(target, sym)
    try {
      const r = opts.run('decide', '--again', '2')
      assert.equal(r.code, 1, `${label}: ${r.said}`)
      assert.match(r.said, /unexpected walk entry/)
    } finally {
      rmSync(sym, { force: true })
    }
  }

  // Unsharded walks preserves --again 0 followed by decide refusal and --again 1 completion without repeating completed visits.
  const unshardedZero = city(t, [A], { walls: survey(read(A)), floors: survey(access(A)) })
  unshardedZero.ok('walls'); unshardedZero.ok('access')
  unshardedZero.ok('walks', '--again', '0')
  assert.match(unshardedZero.run('decide').said, /no walk came out the same/)
  const resumed = unshardedZero.ok('walks', '--again', '1')
  assert.match(resumed.said, /0 to walk/)
  unshardedZero.ok('decide')
})
