// Which fitted buildings of a built San Francisco stay (#2580): one `keep KEY` or `hold KEY` for every floor plan in it, from the
// walls, the floors and the player's own walks on that very build. No GPU, no browser.
//
//   node test/keep-buildings.mjs walls  CITY --survey BIN [--part 2/4]     core/examples/survey_walls.rs, kept with its inputs
//   node test/keep-buildings.mjs access CITY --survey BIN [--part 2/4]     the same with --access
//   node test/keep-buildings.mjs walks  CITY --core CORE.wasm [--pace walk] [--seconds 240] [--again 1]
//                                                                          test/walk-buildings.mjs, for all the first two did not hold
//   node test/keep-buildings.mjs decide CITY --core CORE.wasm [--pace walk] [--fitter FIT_ROOMS]
//   CITY: --dist DIST --plans PLANS.bpl1 --routes ROUTES --copies COPIES [--copies MORE] [--ways WAYS] --out DIR
//
// Queue the first three through heavy.mjs. PLANS is the BPL1 section in that build, ROUTES what `fit_rooms` printed for it, and
// COPIES its input: a line for every tile copy of every building. The tiles are always read from DIST, whatever folder COPIES names.
// WAYS has the walk between approach and kerb for each `open-yard` route in ROUTES, and for nothing else.
//
// `decide` reads the raw output again. It writes DIR/choices.txt for `building_rules select-plans`, DIR/routes.txt with the routes
// of what stays, DIR/ways.txt with their lines of WAYS where it was given, and DIR/decision.json with the reasons. Evidence that is
// stale, cut short, about another build or at odds with itself is no evidence: it says what is wrong and writes none of them. Ends
// 0 where every plan stays, so this build is proven as it is. Ends 3 where some are held: build the smaller selection and check it
// from the start, since a building next to one that went has other walls. Ends 1 where nothing could be decided.
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { ground } from '../ground.mjs'
import { checkBuildingIdentity } from '../sf/building-release.mjs'
import { placeLandmarks } from '../sf/landmarks.mjs'
import { rulesFile } from '../sf/place-rules.mjs'
import { cityFiles, sha, walkInputs } from './lib/walk-evidence.mjs'
import { LEVEL, PATCH, openPlans, yardWays } from './lib/walker.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fail = (why) => { throw new Error(why) }
const KEY = /^[0-9a-f]{16}$/
const whole = (word) => (/^-?\d+$/.test(word ?? '') ? Number(word) : fail(`\`${word}\` is not a whole number`))
/** A file of whole lines. The last one has its end too, or the file was cut. */
const lines = (text, what) => (text.endsWith('\n') ? text.slice(0, -1).split('\n') : fail(`${what} is empty or cut short`))

/** The floor and roof of every plan in a whole `BPL1` section, by key. `select-plans` reads the same file with the core's own
 * reader and wants exactly these keys, so a change of the format cannot pass here unseen. */
export function planRows(bytes, encoded) {
  if (bytes.length < 8 || bytes.toString('latin1', 0, 4) !== 'BPL1') fail('the plans are not a BPL1 section')
  const rows = new Map()
  let at = 8, last = ''
  for (let n = bytes.readUInt32LE(4); n > 0; n--) {
    if (at + 20 > bytes.length) fail('the plans are cut short')
    const key = bytes.readBigUInt64LE(at).toString(16).padStart(16, '0'), floor = bytes.readInt16LE(at + 16), rise = bytes.readUInt16LE(at + 18)
    if (key <= last) fail(`plan ${key} is there twice or out of order`)
    rows.set(last = key, { floor, roof: floor + (rise & 0x7fff) })
    const start = at
    at += rise & 0x8000 ? 24 : 20
    encoded?.set(key, bytes.subarray(start, at))
  }
  if (at !== bytes.length || !rows.size) fail('the plans are not one whole section')
  return rows
}

/** The open routes by key: one for every plan and no other, starting on that plan's own floor. An `open-yard` one has its `way`
 * to the kerb and that `wayLine` out of `ways`, the text of WAYS or null. */
export function routeRows(text, rows, ways = null) {
  const seen = new Set(), routes = new Map(), kerbs = yardWays(ways ?? '')
  for (const line of lines(text, 'the route list')) {
    const [key, word, ...rest] = line.split(' ')
    if (!KEY.test(key) || !word || (word !== 'open' && word !== 'open-yard' && rest.length)) fail(`not a route: ${line.slice(0, 60)}`)
    if (seen.has(key)) fail(`${key} is in the route list twice`)
    seen.add(key)
    if (word !== 'open' && word !== 'open-yard') continue
    const yard = word === 'open-yard', wayLine = yard ? kerbs.get(key)?.line ?? fail(`${key} has a door on open ground and no way to the kerb: give --ways`) : null
    if (yard) kerbs.delete(key)
    const [{ floors, way }] = openPlans(line, yard ? `${wayLine}\n` : null), row = rows.get(key) ?? fail(`${key} has a route and no plan`)
    if (floors[0] !== row.floor || floors.at(-1) >= row.roof || floors.some((y, n) => n && y <= floors[n - 1])) fail(`the route of ${key} is not for its plan`)
    routes.set(key, { floors, line, ...(yard ? { way, wayLine } : {}) })
  }
  for (const key of kerbs.keys()) fail(`${key} has a way to the kerb and no open-yard route`)
  for (const key of rows.keys()) if (!routes.has(key)) fail(`${key} has a plan and no route`)
  return routes
}

/** How far past its square a finest tile holds outlines (`LEVELS` in engine/bay/earth.py), in cells. */
const MARGIN = 80
/** The tiles an outline is in, from the bounds in its key (`houses::record::key`). */
export function tilesOf(key, size) {
  const k = BigInt(`0x${key}`), field = (shift, bits) => Number((k >> shift) & ((1n << bits) - 1n))
  const range = (low, long) => { const out = []; for (let i = Math.floor((low - MARGIN) / size); i * size - MARGIN <= low + long; i++) if (low < (i + 1) * size + MARGIN) out.push(i); return out }
  const across = range(field(43n, 21n) - (1 << 20), field(11n, 11n)), down = range(field(22n, 21n) - (1 << 20), field(0n, 11n))
  return across.flatMap((x) => down.map((z) => `${x}_${z}`))
}

/** Every planned building's roof and tiles. `missing`: tiles that hold its outline and are not in the list. */
export function copyRows(texts, rows, tiles, size) {
  const sites = new Map(), order = [], taken = new Set()
  for (const text of texts) for (const line of lines(text, 'the copies')) {
    const [key, row, roof, ...path] = line.split(' '), tile = basename(path.join(' '), '.bay')
    if (!KEY.test(key) || !tile) fail(`not a copy: ${line.slice(0, 60)}`)
    if (!rows.has(key)) continue
    if (!tiles[tile]) fail(`${key} names tile ${tile}, which this release does not have`)
    const site = sites.get(key) ?? { roof: whole(roof), tiles: [] }
    if (site.roof !== whole(roof)) fail(`${key} has two different roofs in the copies`)
    if (site.tiles.includes(tile) || taken.has(`${tile} ${whole(row)}`)) fail(`${key} repeats a copy in tile ${tile}`)
    taken.add(`${tile} ${whole(row)}`)
    site.tiles.push(tile)
    sites.set(key, site)
    order.push([key, row, roof, tile])
  }
  for (const key of rows.keys()) {
    const site = sites.get(key) ?? fail(`${key} has a plan and no copy`), due = tilesOf(key, size)
    const stray = site.tiles.find((tile) => !due.includes(tile))
    if (stray) fail(`${key} does not reach tile ${stray}`)
    site.missing = due.filter((tile) => !site.tiles.includes(tile))
  }
  return { sites, order }
}

/** What the native survey calls too little, from its own source. */
export function surveyLimits(read = (name) => readFileSync(join(here, '../core/src/bay', name), 'utf8')) {
  const of = (file, name) => Number((read(file).match(new RegExp(`pub const ${name}: \\w+ = ([\\d_.]+);`)) ?? fail(`${file} has no ${name}`))[1].replaceAll('_', ''))
  return { reach: of('admission.rs', 'REACH'), room: of('floor_access.rs', 'ROOM'), storey: of('floor_access.rs', 'STOREY') }
}

const N = '-?\\d+', XYZ = `${N} ${N} ${N}`
const READ = /^(\d+) \d+ \d+ panes \d+ \d+ \d+ \d+ \d+ missing (\d+) landmarks \d+(?: glass-walls)? reviews (\d+) door (street|yard)$/
const PLACE = new RegExp(`^(\\S+) floor ${N} cells \\d+ low ${XYZ} high ${XYZ} at ${XYZ} inward -?[\\d.]+ -?[\\d.]+$`)
const FAULTS = ['hole', 'blind', 'shut', 'review']

/**
 * What one run of `survey_walls` holds against each building, by key: an empty list is clean. Its lines have to add up to its
 * exit code and to the count it closes with (`said`), so a line lost or an older format is refused rather than taken for clean.
 */
export function readSurvey(kind, { text, exit, said }, { rows, routes, sites, limits }) {
  const out = new Map(), tally = {}, note = (name) => { tally[name] = (tally[name] ?? 0) + 1 }
  let at = null, missing = false
  const close = () => { if (at && (at.due || at.reviews)) fail(`the ${kind} survey of ${at.key} is not whole`) }
  const open = (key, more) => {
    close()
    if (!routes.has(key)) fail(`the ${kind} survey has ${key}, which has no plan`)
    if (out.has(key)) fail(`${key} is in the ${kind} survey twice`)
    out.set(key, new Set())
    at = { key, ...more }
  }
  const hold = (why) => out.get(at.key).add(`${kind}: ${why}`)
  for (const line of lines(text, `the ${kind} survey`)) {
    const [key, word, ...rest] = line.split(' '), tail = rest.join(' '), floors = routes.get(key)?.floors.length
    const bad = () => fail(`the ${kind} survey has a line that cannot be read: ${line.slice(0, 80)}`)
    if (!KEY.test(key)) bad()
    if (word === 'refused' && tail) { open(key, { refused: true }); hold(`refused ${tail}`); note(`refused ${tail}`); continue }
    if (kind === 'walls' && word === 'read') {
      const [, n, gone, reviews, door] = tail.match(READ) ?? bad()
      open(key, { reviews: Number(reviews) })
      if ((door === 'yard') !== Boolean(routes.get(key).way)) fail(`the walls survey found a ${door} door on ${key}, at odds with its route`)
      if (Number(n) !== floors) fail(`the walls survey read ${n} floors of ${key}, which has ${floors}`)
      if (Number(gone)) { missing = true; hold('columns missing') }
      continue
    }
    if (kind === 'access' && word === 'access') {
      open(key, { due: true, seen: new Set() })
      if (rest.length !== floors) fail(`the access survey read ${rest.length} floors of ${key}, which has ${floors}`)
      for (const [n, share] of rest.entries()) {
        if (!/^(0|1|0\.\d+)$/.test(share)) bad()
        if (Number(share) < limits.reach) { hold(`low floor ${n}`); note('low access') }
      }
      continue
    }
    // Everything else is about the building just opened.
    if (key !== at?.key || at.refused) bad()
    if (kind === 'walls' && FAULTS.includes(word)) {
      const [, what] = tail.match(PLACE) ?? bad()
      if (word === 'review' && --at.reviews < 0) fail(`the walls survey has more reviews of ${key} than it counts`)
      hold(`${word} ${what}`); note(`${word} ${what}`)
    } else if (kind === 'access' && word === 'shell' && at.due) {
      const [roof, top, , more] = rest.map(whole)
      if (rest.length !== 3 || more !== undefined || roof !== sites.get(key).roof || top !== rows.get(key).roof) fail(`the access survey measured another roof on ${key}`)
      at.due = false
    } else if (kind === 'access' && (word === 'detached' || word === 'above') && !at.due) {
      const [level, cells, x0, z0, x1, z1] = rest.map(whole)
      const sound = rest.length === 6 && (word === 'above' ? level === floors : level >= 0 && level < floors)
      if (!sound || at.seen.has(`${word} ${level}`) || cells < limits[word === 'above' ? 'storey' : 'room'] || cells > (x1 - x0 + 1) * (z1 - z0 + 1)) bad()
      at.seen.add(`${word} ${level}`)
      hold(word === 'above' ? 'above, room for a storey' : `detached floor ${level}`); note(word)
    } else bad()
  }
  close()
  const [, count, counts] = said.match(/^(\d+) buildings, (\{.*\})$/) ?? fail(`the ${kind} survey did not say how it ended`)
  if (Number(count) !== out.size || !isDeepStrictEqual({ ...JSON.parse(counts) }, tally)) fail(`the ${kind} survey closes with ${said}, and its lines do not add up to that`)
  const names = Object.keys(tally), due = missing || names.some((name) => !name.startsWith('review ')) ? 2 : names.length ? 3 : 0
  if (exit !== due) fail(`the ${kind} survey ended with ${exit}, and its lines say ${due}`)
  return out
}

/** The room a body needs over a floor (cells): test/lib/walker.mjs. */
const BODY = 18
const STOPS = ['blocked', 'tight', 'steering', 'height', 'start', 'cheat']

/**
 * Whether a walk from a door on open ground began at the kerb, came along every place of the way before it went in, and after it
 * was out again along all of them back to where it began. `trod` is what the walker says of it.
 */
function fromKerb({ start, trod, reached, ticks }, way) {
  if (!Array.isArray(trod) || !Array.isArray(start)) return false
  const off = ([x, z], [u, v]) => Math.hypot(x - u, z - v), middle = ([x, z]) => [x + 0.5, z + 0.5], began = [start[0], start[2]], last = way.length - 1
  const due = [...way.keys()].slice(0, -1).reverse().map((n) => ['in', n]).concat([...way.keys()].map((n) => ['out', n]))
  return off(began, middle(way[last])) <= PATCH && trod.length === due.length && due.every(([to, n], i) => {
    const [a, b, x, z, tick] = trod[i], after = to === 'in' ? 0 : reached.at(-1)[3], until = to === 'in' ? reached[0][3] : ticks
    return a === to && b === n && off([x, z], to === 'out' && n === last ? began : middle(way[n])) <= PATCH && tick >= Math.max(after, trod[i - 1]?.[4] ?? 0) && tick <= until
  })
}

/** What the walks hold against each building walked, by key, null where it passed. `inputs` is what they must have stood on. */
export function readWalks({ inputs: stood, log, summary }, inputs, routes) {
  for (const name of new Set([...Object.keys(inputs), ...Object.keys(stood)])) if (!isDeepStrictEqual(stood[name], inputs[name])) fail(`the walks are stale: they stood on another ${name}`)
  if (!isDeepStrictEqual(summary.inputs, stood) || summary.log !== sha(log)) fail('the summary of the walks is not of these walks: run walks again to finish them')
  if (summary.left !== 0 || summary.walked !== summary.buildings) fail(`${summary.left} walks are left: run them first`)
  if (!summary.again?.length || !summary.again.every((a) => a.here && a.wentAway && a.returned && a.same)) fail('no walk came out the same once its tiles had gone and come again')
  const out = new Map()
  for (const line of lines(log, 'the log of the walks')) {
    const w = JSON.parse(line), { floors, way: yard } = routes.get(w.id) ?? fail(`a walk of ${w.id}, which has no plan`)
    if (out.has(w.id)) fail(`${w.id} was walked twice: name another folder and walk it once`)
    if (w.pace !== inputs.pace || w.floors !== floors.length || w.climb !== floors.at(-1) - floors[0]) fail(`the walk of ${w.id} is not of its route`)
    if (!yard && w.trod) fail(`the walk of ${w.id} has a way to the kerb, which its route does not`)
    if (w.outcome !== 'passed') {
      if (!STOPS.includes(w.outcome) || !(w.stopped || w.cheats?.length)) fail(`the walk of ${w.id} did not say how it ended`)
      out.set(w.id, `walk: ${w.outcome}${w.stopped?.stage ? ` at ${w.stopped.stage}` : ''}`)
      continue
    }
    // Up to every landing and down again, on its own floor each time, and back in the street.
    const way = [...floors.map((y, n) => ['up', n, y]), ...floors.map((y, n) => ['down', n, y]).slice(0, -1).reverse()]
    const went = w.reached?.length === way.length && way.every(([to, n, y], i) => { const [a, b, feet, tick] = w.reached[i]; return a === to && b === n && Math.abs(feet - y - 1) <= LEVEL && tick > (w.reached[i - 1]?.[3] ?? 0) && tick <= w.ticks })
    if (w.stopped || w.cheats || !w.returned || !w.settled?.grounded || w.top !== floors.length - 1 || !went) fail(`the walk of ${w.id} says it passed and did not go all the way`)
    if (yard && !fromKerb(w, yard)) fail(`the walk of ${w.id} says it passed and did not go from the kerb and back to it`)
    out.set(w.id, w.lowest >= BODY ? null : 'walk: no headroom')
  }
  return out
}

/** The build, its plans, and all that evidence about them must have stood on. */
export async function openEvidence({ dist, plans, routes: routesAt, ways, copies }) {
  const held = await ground(dist)
  if (held.remote) fail('--dist has to be a folder')
  const pointer = JSON.parse(held.bytes), manifestBytes = Buffer.from(await (await held.read(new URL(pointer.manifest, held.pointer))).arrayBuffer())
  const manifest = JSON.parse(manifestBytes), { buildings } = manifest
  if (!checkBuildingIdentity(pointer, manifestBytes, held.rules, buildings?.source)) fail('this release has no floor plans')
  const files = cityFiles(held), listed = (pointer.offline?.objects ?? []).map((o) => [o.path.replace(/^bay\//, ''), o.sha256])
  for (const [name, digest] of [...listed, ...Object.entries(buildings.inputs ?? {})]) if (name in files && files[name] !== digest) fail(`${name} is not the one this release was built with`)
  const planBytes = readFileSync(plans), rows = planRows(planBytes)
  if (!held.rules.subarray(-planBytes.length).equals(planBytes)) fail('these plans are not the ones in this release')
  const routeBytes = readFileSync(routesAt), wayBytes = ways === undefined ? null : readFileSync(ways), routes = routeRows(routeBytes.toString('utf8'), rows, wayBytes && wayBytes.toString('utf8'))
  const level = manifest.levels.find((l) => l.level === 0), sf = dirname(fileURLToPath(held.pointer)), root = join(sf, dirname(pointer.manifest))
  const { sites, order } = copyRows(copies.map((file) => readFileSync(file, 'utf8')), rows, level.tiles, level.size)
  const used = [...new Set(order.map(([, , , tile]) => tile))].sort()
  for (const tile of used) readTile(level.tiles, root, tile)
  // The landmarks where every core puts them, a line each, as `survey_walls` takes them.
  const placed = []
  await placeLandmarks({ bay_hero: (...at) => placed.push(at.join(' ')) }, JSON.parse(held.heroes), held.landmarks)
  const placements = placed.map((line) => `${line}\n`).join(''), limits = surveyLimits()
  const inputs = {
    release: held.release, source: buildings.source, rules: sha(held.rules), plans: sha(planBytes), routes: sha(routeBytes), ways: wayBytes && sha(wayBytes), files, limits,
    copies: sha(order.map((row) => row.join(' ')).join('\n')), tiles: sha(used.map((tile) => `${tile} ${level.tiles[tile].sha256}`).join('\n')), placements: sha(placements),
  }
  return {
    held, buildings, rows, routes, sites, limits, inputs, placements, routeBytes, wayBytes,
    order, level, root, manifest: join(sf, pointer.manifest), planBytes, bay: join(sf, '../bay'), rulesPath: join(sf, '../bay', rulesFile(pointer)),
    copies: order.map(([key, row, roof, tile]) => `${key} ${row} ${roof} ${join(root, level.tiles[tile].path)}\n`).join(''),
  }
}

function readTile(tiles, root, tile) {
  const { path, bytes, sha256 } = tiles[tile]
  if (path !== `tiles/0/${tile}.bay`) fail(`tile ${tile} is at ${path}`)
  const data = readFileSync(join(root, path))
  if (data.length !== bytes || sha(data) !== sha256) fail(`tile ${tile} is not the one this release lists`)
  return data
}

/** A walk can go all the way to the last point in WAYS without leaving the garden. Fit these entrances again with
 * the built city's own roads and neighbours. The original fitter chose the door, floor plan and path together. */
function checkKerbs(city, fitter, out) {
  const yards = new Set([...city.routes].filter(([, r]) => r.way).map(([key]) => key))
  if (!yards.size) return null
  if (!fitter) fail('open-yard routes need --fitter FIT_ROOMS to check the way to the kerb')
  const binary = sha(readFileSync(fitter)), dir = mkdtempSync(join(out, '.kerbs-')), at = (name) => join(dir, name)
  const run = (name, exe, args, input = '') => {
    const r = spawnSync(exe, args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (r.status !== 0) fail(`${name} failed: ${r.error?.message ?? (r.stderr || r.signal || r.status)}`)
    return r.stdout
  }
  try {
    const reply = run('rebuild fit_rooms to check kerbs', resolve(fitter), ['--check-kerbs', join(here, '../core')])
    if (reply !== 'kerb rules match\n') fail('rebuild fit_rooms for the current kerb rules')
    const { level, root, planBytes, held } = city
    // Give the fitter a closed folder. It sees only verified tiles, including the adjoining ones on either side of
    // a seam. A search from a building's bounds reaches less than one 250 m tile beyond them (bay/approach.rs).
    if (level.size !== 2500) fail('unexpected tile size for the walk to the kerb')
    const near = new Set()
    for (const key of yards) for (const tile of tilesOf(key, level.size)) {
      const [x, z] = tile.split('_').map(Number)
      for (let i = x - 1; i <= x + 1; i++) for (let k = z - 1; k <= z + 1; k++) {
        const name = `${i}_${k}`
        if (level.tiles[name]) near.add(name)
      }
    }
    for (const tile of near) writeFileSync(at(`${tile}.bay`), readTile(level.tiles, root, tile))
    const copies = city.order.filter(([key]) => yards.has(key)).map(([key, row, roof, tile]) => `${key} ${row} ${roof} ${at(tile + '.bay')}\n`).join('')
    if (sha(readFileSync(city.manifest)) !== held.release) fail('the manifest changed while checking the kerbs')
    run('public_streets', 'python3', ['-B', join(here, '../bay/public_streets.py'), city.manifest, at('streets')])
    writeFileSync(at('rules'), held.rules.subarray(0, -planBytes.length))
    writeFileSync(at('placements'), city.placements)
    for (const name of ['kerbs', 'bridges', 'tunnels', 'marks', 'landmarks']) writeFileSync(at(name + '.bin'), Buffer.from(held[name]))
    const routes = run('fit_rooms', resolve(fitter), [dir, at('rules'), at('placements'), at('plans'), '--copies', '--doorless', at('ways'), at('streets')], copies)
    if (sha(readFileSync(fitter)) !== binary) fail('fit_rooms changed while checking the kerbs')
    const original = new Map(), fitted = new Map()
    planRows(planBytes, original)
    const rows = planRows(readFileSync(at('plans')), fitted)
    for (const key of yards) if (!rows.has(key)) fail(`fit_rooms did not reproduce the yard entrance of ${key}`)
    if (rows.size !== yards.size) fail('fit_rooms added a yard entrance')
    const checked = routeRows(routes, rows, readFileSync(at('ways'), 'utf8'))
    for (const key of yards) {
      if (!fitted.get(key)?.equals(original.get(key))) fail(`${key} plan differs on the built city`)
      if (checked.get(key).line !== city.routes.get(key).line) fail(`${key} route differs on the built city`)
      if (checked.get(key).wayLine !== city.routes.get(key).wayLine) fail(`${key} way to the kerb differs on the built city`)
    }
    return { yards: yards.size, fitter: binary, streets: sha(readFileSync(at('streets'))), tiles: near.size }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const stale = (what, stood, inputs) => { for (const name of Object.keys({ ...stood, ...inputs })) if (!isDeepStrictEqual(stood?.[name], inputs[name])) fail(`${what} is stale: it stood on another ${name}`) }

/** Runs the survey over one part and keeps what it printed beside what it stood on. */
export function record(kind, city, { survey, part = '1/1', out }) {
  const [n, of] = (part.match(/^([1-9]\d*)\/([1-9]\d*)$/) ?? fail('expected --part N/OF')).slice(1).map(Number)
  if (n > of) fail('no such part')
  const name = `${kind}-${n}-of-${of}`, at = (end) => join(out, name + end), binary = sha(readFileSync(survey))
  if (existsSync(at('.json'))) {
    const was = JSON.parse(readFileSync(at('.json'), 'utf8'))
    stale(at('.json'), { ...was.inputs, survey: was.survey }, { ...city.inputs, survey: binary })
    return `${name} is recorded already`
  }
  writeFileSync(join(out, 'copies.txt'), city.copies, { mode: 0o600 })
  writeFileSync(join(out, 'placements.txt'), city.placements, { mode: 0o600 })
  const stdin = openSync(join(out, 'copies.txt'), 'r'), stdout = openSync(at('.partial'), 'w', 0o600)
  const ran = spawnSync(resolve(survey), [city.bay, city.rulesPath, join(out, 'placements.txt'), '--part', `${n}/${of}`, ...(kind === 'access' ? ['--access'] : [])], { stdio: [stdin, stdout, 'pipe'], encoding: 'utf8' })
  closeSync(stdin); closeSync(stdout)
  if (ran.error) throw ran.error
  if (![0, 2, 3].includes(ran.status)) fail(`the ${kind} survey failed (${ran.signal ?? ran.status}): ${ran.stderr.trim()}`)
  const text = readFileSync(at('.partial'), 'utf8'), said = ran.stderr.trim().split('\n').at(-1)
  readSurvey(kind, { text, exit: ran.status, said }, city)
  renameSync(at('.partial'), at('.txt'))
  writeFileSync(at('.json'), JSON.stringify({ version: 1, kind, part: [n, of], inputs: city.inputs, survey: binary, exit: ran.status, said, output: sha(text) }, null, 2) + '\n', { mode: 0o600 })
  return `${name}: ${said}`
}

/** What the walls, the floors and the copies hold against every building, by key. */
export function readRecords(city, out) {
  const reasons = new Map([...city.rows.keys()].map((key) => [key, city.sites.get(key).missing.map((tile) => `copies: tile ${tile} missing`)]))
  let survey = null
  for (const kind of ['walls', 'access']) {
    const files = readdirSync(out).filter((name) => new RegExp(`^${kind}-\\d+-of-\\d+\\.json$`).test(name)).sort(), done = new Map(), parts = new Set()
    if (!files.length) fail(`no ${kind} survey in ${out}: record one first`)
    for (const file of files) {
      const was = JSON.parse(readFileSync(join(out, file), 'utf8')), text = readFileSync(join(out, file.replace(/json$/, 'txt')), 'utf8')
      stale(file, was.inputs, city.inputs)
      if (was.version !== 1 || was.kind !== kind || file !== `${kind}-${was.part.join('-of-')}.json` || was.part[1] !== files.length) fail(`${file} is not one of ${files.length} parts of one ${kind} survey`)
      if (was.output !== sha(text)) fail(`${file} is of another output`)
      if ((survey ??= was.survey) !== was.survey) fail(`${file} was made by another build of survey_walls than the rest`)
      parts.add(was.part[0])
      for (const [key, held] of readSurvey(kind, { ...was, text }, city)) { if (done.has(key)) fail(`${key} is in two parts of the ${kind} survey`); done.set(key, held) }
    }
    if (parts.size !== files.length) fail(`parts of the ${kind} survey are missing`)
    for (const [key, held] of reasons) held.push(...(done.get(key) ?? fail(`${key} is not in the ${kind} survey`)))
  }
  return { reasons, survey }
}

const toWalk = (reasons) => [...reasons].filter(([, held]) => !held.length).map(([key]) => key)

/** One decision for every plan. Throws where the evidence cannot carry one. */
export async function decide(city, { out, core, fitter, pace = 'walk' }) {
  const { reasons, survey } = readRecords(city, out), due = toWalk(reasons), at = (name) => join(out, 'walks', name)
  let walks = null
  if (due.length) {
    if (!existsSync(at('summary.json'))) fail(`${due.length} buildings are not walked: run walks first`)
    walks = await walkInputs({ held: city.held, core, routes: city.routeBytes, ways: city.wayBytes, pace })
    const cores = [city.buildings.coreSha256, city.buildings.serverCoreSha256].filter(Boolean)
    if (cores.length && !cores.includes(walks.core)) fail('that core is not one this release was built with')
    const read = (name) => (existsSync(at(name)) ? readFileSync(at(name), 'utf8') : '')
    const done = readWalks({ inputs: JSON.parse(read('inputs.json')), log: read('walks.jsonl'), summary: JSON.parse(read('summary.json')) }, walks, city.routes)
    for (const key of due) {
      if (!done.has(key)) fail(`${key} is not walked: run walks first`)
      if (done.get(key)) reasons.get(key).push(done.get(key))
    }
  }
  const kerbs = checkKerbs(city, fitter, out)
  const kept = toWalk(reasons), held = Object.fromEntries([...reasons].filter(([, why]) => why.length)), why = {}
  for (const list of Object.values(held)) for (const name of new Set(list.map((r) => r.replace(/ (floor \d+|at .*|tile .*)$/, '')))) why[name] = (why[name] ?? 0) + 1
  const outcome = !kept.length ? 'nothing' : kept.length === reasons.size ? 'proven' : 'rebuild'
  return { version: 1, outcome, buildings: reasons.size, kept: kept.length, walked: due.length, why, inputs: city.inputs, survey, walks, kerbs, held }
}

const NEXT = {
  proven: 'every plan in this build passed on this build: nothing to change',
  rebuild: 'run building_rules select-plans with choices.txt, build a release from the plans it writes, then record and decide again in a new folder with those plans, routes.txt and, where there is one, ways.txt. This build still has the held ones, and nothing here speaks for the next',
  nothing: 'no plan passed: there is nothing to build',
}

async function main() {
  const { values: o, positionals: [step, ...rest] } = parseArgs({ allowPositionals: true, options: {
    dist: { type: 'string' }, plans: { type: 'string' }, routes: { type: 'string' }, ways: { type: 'string' }, copies: { type: 'string', multiple: true }, out: { type: 'string' },
    survey: { type: 'string' }, fitter: { type: 'string' }, part: { type: 'string' }, core: { type: 'string' }, pace: { type: 'string', default: 'walk' }, seconds: { type: 'string' }, again: { type: 'string' },
  } })
  const needs = { walls: ['survey'], access: ['survey'], walks: ['core'], decide: ['core'] }[step]
  if (!needs || rest.length) fail('say walls, access, walks or decide: see the top of this file')
  for (const name of ['dist', 'plans', 'routes', 'copies', 'out', ...needs]) if (!o[name]) fail(`--${name} is needed: see the top of this file`)
  const out = resolve(o.out), at = (name) => join(out, name)
  mkdirSync(out, { recursive: true, mode: 0o700 })
  // Whatever stops this run, an earlier decision does not outlive it.
  for (const name of ['choices.txt', 'routes.txt', 'ways.txt', 'decision.json']) rmSync(at(name), { force: true })
  const city = await openEvidence(o)
  if (step === 'walls' || step === 'access') { console.log(record(step, city, { ...o, out })); return 0 }
  if (step === 'walks') {
    const due = toWalk(readRecords(city, out).reasons)
    if (!due.length) { console.log('every building is held already: nothing to walk'); return 0 }
    writeFileSync(at('to-walk.txt'), due.join('\n') + '\n', { mode: 0o600 })
    const more = ['pace', 'seconds', 'again'].flatMap((name) => (o[name] ? [`--${name}`, o[name]] : []))
    const ran = spawnSync(process.execPath, [join(here, 'walk-buildings.mjs'), '--dist', o.dist, '--core', o.core, '--routes', o.routes, ...(o.ways === undefined ? [] : ['--ways', o.ways]), '--out', at('walks'), '--only', `@${at('to-walk.txt')}`, '--skip-done', ...more], { stdio: 'inherit' })
    return ran.status ?? 1
  }
  const said = await decide(city, { out, fitter: o.fitter, core: readFileSync(o.core), pace: o.pace }), stays = (key) => !(key in said.held)
  const stay = [...city.routes].filter(([key]) => stays(key)).map(([, route]) => route), files = {
    'choices.txt': [...city.rows.keys()].map((key) => `${stays(key) ? 'keep' : 'hold'} ${key}\n`).join(''),
    'routes.txt': stay.map(({ line }) => `${line}\n`).join(''),
    ...(city.wayBytes ? { 'ways.txt': stay.filter(({ way }) => way).map(({ wayLine }) => `${wayLine}\n`).join('') } : {}),
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(at(name), text, { mode: 0o600 })
  const wrote = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha(text)]))
  writeFileSync(at('decision.json'), JSON.stringify({ ...said, wrote, next: NEXT[said.outcome] }, null, 2) + '\n', { mode: 0o600 })
  console.log(`${said.outcome}: ${said.kept} of ${said.buildings} stay. ${NEXT[said.outcome]}\n${JSON.stringify(said.why)}`)
  return said.outcome === 'proven' ? 0 : 3
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code), (error) => { console.error(`keep-buildings: ${error.message}`); process.exit(1) })
}
