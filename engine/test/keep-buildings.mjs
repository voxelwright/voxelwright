// Which fitted buildings of a built San Francisco stay (#2580): one `keep KEY` or `hold KEY` for every floor plan in it, from the
// walls, the floors and the player's own walks on that very build. No GPU, no browser.
//
//   node test/keep-buildings.mjs walls  CITY --survey BIN [--part 2/4]     core/examples/survey_walls.rs, kept with its inputs
//   node test/keep-buildings.mjs access CITY --survey BIN [--part 2/4]     the same with --access
//   node test/keep-buildings.mjs walks  CITY --core CORE.wasm [--part 2/4] [--pace walk] [--seconds 240] [--again 1]
//                                                                          test/walk-buildings.mjs, for all the first two did not hold
//   node test/keep-buildings.mjs decide CITY --core CORE.wasm [--pace walk] [--again 1] [--fitter FIT_ROOMS]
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
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { ground } from '../ground.mjs'
import { checkBuildingIdentity } from '../sf/building-release.mjs'
import { placeLandmarks } from '../sf/landmarks.mjs'
import { rulesFile } from '../sf/place-rules.mjs'
import { cityFiles, inputsDigest, recordDigest, sha, walkInputs } from './lib/walk-evidence.mjs'
import { LEVEL, PATCH, PUSH, openPlans, yardWays } from './lib/walker.mjs'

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
    const [{ approach, route: pts, floors, way }] = openPlans(line, yard ? `${wayLine}\n` : null), row = rows.get(key) ?? fail(`${key} has a route and no plan`)
    if (floors[0] !== row.floor || floors.at(-1) >= row.roof || floors.some((y, n) => n && y <= floors[n - 1])) fail(`the route of ${key} is not for its plan`)
    const entry = { floors, line, ...(yard ? { way, wayLine } : {}) }
    Object.defineProperties(entry, { approach: { value: approach }, landing: { value: pts[2] } })
    routes.set(key, entry)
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
const finitePoint = (p, n) => Array.isArray(p) && p.length === n && p.every((v) => typeof v === 'number' && Number.isFinite(v))

function fromKerb({ start, trod, reached, ticks }, way) {
  if (!Array.isArray(trod) || !finitePoint(start, 3)) return false
  const off = ([x, z], [u, v]) => Math.hypot(x - u, z - v), middle = ([x, z]) => [x + 0.5, z + 0.5], began = [start[0], start[2]], last = way.length - 1
  const due = [...way.keys()].slice(0, -1).reverse().map((n) => ['in', n]).concat([...way.keys()].map((n) => ['out', n]))
  return off(began, middle(way[last])) <= PATCH && trod.length === due.length && due.every(([to, n], i) => {
    const step = trod[i]
    if (!Array.isArray(step) || step.length !== 5) return false
    const [a, b, x, z, tick] = step, after = to === 'in' ? 0 : reached.at(-1)[3], until = to === 'in' ? reached[0][3] : ticks
    return a === to && b === n && typeof x === 'number' && Number.isFinite(x) && typeof z === 'number' && Number.isFinite(z) && Number.isSafeInteger(tick) && off([x, z], to === 'out' && n === last ? began : middle(way[n])) <= PATCH && tick >= Math.max(after, i ? trod[i - 1][4] : 0) && tick <= until
  })
}

/** Splits `--part N/OF` into `[n, of]` (`1 <= n <= of`). */
export function parsePart(part) {
  const match = typeof part === 'string' && part.match(/^([1-9]\d*)\/([1-9]\d*)$/)
  if (!match) fail('expected --part N/OF')
  const [n, of] = match.slice(1).map(Number)
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(of) || n > of) fail('no such part')
  return [n, of]
}

/**
 * Splits `due` into `of` contiguous parts in `routes` order, minimizing the busiest part's floor count so each shard stays
 * spatially grouped as `walk-buildings.mjs` walks it. Fewer than `of` due buildings leave trailing parts empty.
 */
export function walkPartitions(due, routes, of) {
  if (!Number.isSafeInteger(of) || of < 1) fail('expected a positive part count')
  const want = new Set(due)
  for (const key of want) if (!routes.has(key)) fail(`${key} has no route`)
  const ordered = [...routes.keys()].filter((key) => want.has(key))
  if (!ordered.length) return Array.from({ length: of }, () => [])
  const weights = ordered.map((key) => routes.get(key).floors.length)
  let lo = 0, hi = 0
  for (const w of weights) { if (w > lo) lo = w; hi += w }
  const fits = (cap) => {
    let parts = 1, load = 0
    for (const w of weights) {
      if (load + w > cap) { parts++; load = w }
      else load += w
    }
    return parts <= of
  }
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (fits(mid)) hi = mid
    else lo = mid + 1
  }
  const cap = lo, parts = []
  let at = 0
  for (let p = 0; p < of; p++) {
    const leftParts = of - p - 1
    if (at >= ordered.length) { parts.push([]); continue }
    const start = at
    let load = weights[at++]
    while (at < ordered.length && load + weights[at] <= cap && (ordered.length - at) > leftParts) load += weights[at++]
    parts.push(ordered.slice(start, at))
  }
  if (at !== ordered.length) fail('walk partition did not cover every due building')
  return parts
}

function parsePace(pace) {
  if (typeof pace !== 'string' || !Object.hasOwn(PUSH, pace)) fail(`no pace ${pace}: ${Object.keys(PUSH).join(', ')}`)
  return pace
}

function parseAgain(raw, { fallback = 1, min = 1 } = {}) {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) fail('--again needs a count')
  const count = Number(raw)
  if (count < min) fail(`--again must be at least ${min}`)
  return count
}

function validateWalkRecord(w, inputs, routes, seen, { expectedSet = null, digest = inputsDigest(inputs), requireInputs = false, label = 'the walks' } = {}) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) fail(`a walk in ${label} cannot be read`)
  if (requireInputs ? (w.inputs !== digest || w.proof !== recordDigest(inputs, w)) : ((w.inputs !== undefined && w.inputs !== digest) || (w.proof !== undefined && w.proof !== recordDigest(inputs, w)))) {
    fail(`a walk of ${w.id ?? 'unknown'} in ${label} stood on other inputs`)
  }
  const route = routes.get(w.id) ?? fail(`a walk of ${w.id}, which has no plan`), { floors, way: yard } = route
  if (seen.has(w.id)) fail(`${w.id} was walked twice: name another folder and walk it once`)
  if (expectedSet && !expectedSet.has(w.id)) fail(`${w.id} does not belong in ${label}`)
  if (w.pace !== inputs.pace || w.floors !== floors.length || w.climb !== floors.at(-1) - floors[0]) fail(`the walk of ${w.id} is not of its route`)
  if (!yard && w.trod) fail(`the walk of ${w.id} has a way to the kerb, which its route does not`)
  if (w.outcome !== 'passed') {
    if (!STOPS.includes(w.outcome) || !(w.stopped || w.cheats?.length)) fail(`the walk of ${w.id} did not say how it ended`)
    return `walk: ${w.outcome}${w.stopped?.stage ? ` at ${w.stopped.stage}` : ''}`
  }
  // Up to every landing and down again, on its own floor each time, and back in the street.
  const way = [...floors.map((y, n) => ['up', n, y]), ...floors.map((y, n) => ['down', n, y]).slice(0, -1).reverse()]
  const went = Number.isSafeInteger(w.ticks) && w.ticks >= 0 && Array.isArray(w.reached) && w.reached.length === way.length && way.every(([to, n, y], i) => {
    const step = w.reached[i]
    if (!Array.isArray(step) || step.length !== 4) return false
    const [a, b, feet, tick] = step
    return a === to && b === n && typeof feet === 'number' && Number.isFinite(feet) && Math.abs(feet - y - 1) <= LEVEL && Number.isSafeInteger(tick) && tick > (i ? w.reached[i - 1][3] : 0) && tick <= w.ticks
  })
  const { approach, landing } = route.approach && route.landing ? route : (() => { const [p] = openPlans(route.line, yard ? `${route.wayLine}\n` : null); return { approach: p.approach, landing: p.route[2] } })()
  const settledOk = w.settled && typeof w.settled === 'object' && w.settled.grounded === true && ((!requireInputs && w.settled.feet === undefined) || (finitePoint(w.settled.feet, 3) && Math.abs(w.settled.feet[1] - (floors.at(-1) + 1)) <= LEVEL && Math.hypot(w.settled.feet[0] - (landing[0] + 0.5), w.settled.feet[2] - (landing[1] + 0.5)) <= PATCH))
  const startOk = yard || !requireInputs || (finitePoint(w.start, 3) && Math.hypot(w.start[0] - (approach[0] + 0.5), w.start[2] - (approach[1] + 0.5)) <= PATCH)
  if (w.stopped !== undefined || w.cheats !== undefined || w.returned !== true || !settledOk || !startOk || w.top !== floors.length - 1 || !went || typeof w.lowest !== 'number' || !Number.isFinite(w.lowest)) fail(`the walk of ${w.id} says it passed and did not go all the way`)
  if (yard && !fromKerb(w, yard)) fail(`the walk of ${w.id} says it passed and did not go from the kerb and back to it`)
  return w.lowest >= BODY ? null : 'walk: no headroom'
}

/** What the walks hold against each building walked, by key, null where it passed. `inputs` is what they must have stood on. */
export function readWalks({ inputs: stood, log, summary }, inputs, routes, { expected = null, again = null, label = 'the walks' } = {}) {
  if (!stood || typeof stood !== 'object' || Array.isArray(stood)) fail(`${label} inputs cannot be read`)
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) fail(`the summary of ${label} cannot be read`)
  for (const name of new Set([...Object.keys(inputs), ...Object.keys(stood)])) if (!isDeepStrictEqual(stood[name], inputs[name])) fail(`${label} are stale: they stood on another ${name}`)
  if (!isDeepStrictEqual(summary.inputs, stood) || summary.log !== sha(log)) fail(`the summary of ${label} is not of these walks: run walks again to finish them`)
  if (summary.left !== 0 || summary.walked !== summary.buildings) fail(`${summary.left} walks are left in ${label}: run them first`)
  if (!Number.isSafeInteger(summary.walked) || summary.walked < 1) fail(`${label} walked no buildings`)
  if (!Array.isArray(summary.again) || !summary.again.length || !summary.again.every((a) => a && a.here === true && a.wentAway === true && a.returned === true && a.same === true)) fail(`no walk came out the same once its tiles had gone and come again in ${label}`)
  const expectedList = expected ? [...expected] : null, expectedSet = expectedList ? new Set(expectedList) : null, digest = inputsDigest(inputs)
  const out = new Map(), outcomes = {}, stoppedById = new Map()
  let upstairs = 0, tallest = 0, ticks = 0
  for (const line of lines(log, `the log of ${label}`)) {
    const w = JSON.parse(line)
    out.set(w.id, validateWalkRecord(w, inputs, routes, out, { expectedSet, digest, requireInputs: Boolean(expectedList), label }))
    outcomes[w.outcome] = (outcomes[w.outcome] ?? 0) + 1
    if (w.outcome === 'passed') { if (w.floors > 1) upstairs++; if (w.floors > tallest) tallest = w.floors }
    else {
      const { id, outcome, floors, top, stopped: s, cheats } = w
      stoppedById.set(id, JSON.parse(JSON.stringify({ id, outcome, floors, top, ...(s ? { stage: s.stage, feet: s.feet, toward: s.toward, met: s.met, at: s.at, kind: s.kind, headroom: s.headroom } : {}), ...(cheats ? { cheats } : {}) })))
    }
    if (typeof w.ticks === 'number') ticks += w.ticks
  }
  const stopped = expectedList ? expectedList.filter((id) => stoppedById.has(id)).map((id) => stoppedById.get(id)) : [...stoppedById.values()]
  if (out.size !== summary.walked) fail(`the summary of ${label} counts ${summary.walked} walks, and the log has ${out.size}`)
  if ((expectedList || summary.outcomes !== undefined) && !isDeepStrictEqual(summary.outcomes, outcomes)) fail(`the summary of ${label} disagrees with the log outcomes`)
  if ((expectedList || summary.upstairs !== undefined) && (summary.upstairs !== upstairs || summary.tallest !== tallest || summary.ticks !== ticks)) fail(`the summary of ${label} disagrees with the log totals`)
  if ((expectedList || summary.stopped !== undefined) && !isDeepStrictEqual(summary.stopped, stopped)) fail(`the summary of ${label} disagrees with the log failures`)
  if (expectedList) {
    for (const key of expectedList) if (!out.has(key)) fail(`${key} is not walked in ${label}: run walks first`)
    if (again !== null) {
      const want = Math.min(expectedList.length, again)
      if (want < 1 || summary.again.length !== want) fail(`reload proof in ${label} has ${summary.again.length} entries, expected ${want}`)
    }
    if (summary.again.length > expectedList.length) fail(`reload proof in ${label} has more entries than buildings`)
    for (const [i, a] of summary.again.entries()) {
      if (a.id !== expectedList[i]) fail(`reload proof ${i} in ${label} is ${a.id ?? 'missing'}, expected ${expectedList[i]}`)
    }
  } else {
    const reloaded = new Set()
    for (const a of summary.again) {
      if (a.id === undefined) continue
      if (reloaded.has(a.id) || !out.has(a.id)) fail(`reload proof for ${a.id} does not belong in ${label}`)
      reloaded.add(a.id)
    }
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
    // Keep the actual release layout. The fitter checks that a missing
    // neighbour is outside the survey before treating it as unknown.
    const manifest = readFileSync(city.manifest)
    if (sha(manifest) !== held.release) fail('the manifest changed while checking the kerbs')
    writeFileSync(at('manifest.json'), manifest)
    const folder = at('tiles/0'), file = (tile) => join(folder, tile + '.bay')
    mkdirSync(folder, { recursive: true })
    for (const tile of near) writeFileSync(file(tile), readTile(level.tiles, root, tile))
    const copies = city.order.filter(([key]) => yards.has(key)).map(([key, row, roof, tile]) => `${key} ${row} ${roof} ${file(tile)}\n`).join('')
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
  const [n, of] = parsePart(part)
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
const WALK_PART = /^walks-([1-9]\d*)-of-([1-9]\d*)$/
const PLAN_FILE = 'walks-parts.json'
const PLAN_TEMP = /^walks-parts\.json\.(\d+)\.[0-9a-f]{16}\.tmp$/
const TEMP_FILE = /^(part\.json|to-walk\.txt|inputs\.json|summary\.json|walks\.jsonl)\.\d+(?:\.[0-9a-f]{16})?\.tmp$/
const UNSHARDED_FILES = new Set(['inputs.json', 'walks.jsonl', 'summary.json'])
const SHARDED_FILES = new Set(['part.json', 'to-walk.txt', 'inputs.json', 'walks.jsonl', 'summary.json'])

/** Lists walk outputs in `out`, separating unsharded `walks` from `walks-N-of-OF` parts and refusing stray or mixed entries. */
function walkEntries(out, { allowPlanTemp = false } = {}) {
  let unsharded = false, hasPlan = false
  const parts = []
  for (const name of readdirSync(out).sort()) {
    if (name === 'walks') {
      if (!statSync(join(out, name)).isDirectory()) fail(`unexpected walk entry ${name} in ${out}`)
      unsharded = true
      continue
    }
    if (name === PLAN_FILE) {
      if (!statSync(join(out, name)).isFile()) fail(`unexpected walk entry ${name} in ${out}`)
      hasPlan = true
      continue
    }
    if (allowPlanTemp && PLAN_TEMP.test(name)) {
      let st
      try { st = lstatSync(join(out, name)) } catch (error) { if (error?.code === 'ENOENT') continue; throw error }
      if (st.isFile()) continue
    }
    if (!name.startsWith('walks-')) continue
    const match = name.match(WALK_PART)
    if (!match || !statSync(join(out, name)).isDirectory()) fail(`unexpected walk entry ${name} in ${out}`)
    const [n, of] = match.slice(1).map(Number)
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(of) || n > of) fail(`unexpected walk entry ${name} in ${out}`)
    parts.push({ name, n, of })
  }
  if (unsharded && (parts.length || hasPlan)) fail(`both unsharded walks and walk parts exist in ${out}`)
  return { unsharded, parts, hasPlan }
}

function checkWalkPlan(file, was, want, { checkAgain = true } = {}) {
  if (!was || typeof was !== 'object' || Array.isArray(was)) fail(`${file} cannot be read`)
  if (was.version !== 1 || !Number.isSafeInteger(was.of) || was.of < 1) fail(`${file} is invalid`)
  if (was.of !== want.of) fail(`walks in ${dirname(file)} are already split into ${was.of} parts, not ${want.of}`)
  stale(file, was.city, want.city)
  stale(file, was.inputs, want.inputs)
  if (was.due !== want.due) fail(`${file} was assigned from another due list`)
  if (!Number.isSafeInteger(was.again) || was.again < 1) fail(`${file} has an invalid reload count`)
  if (checkAgain && was.again !== want.again) fail(`${file} already used --again ${was.again}, not ${want.again}`)
}

function isDeadPid(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return false } catch (error) { return error?.code === 'ESRCH' }
}

/** Removes abandoned plan temps (either hard-linked to the published plan or owned by a dead PID) without touching live publishers. */
function cleanPlanTemps(out) {
  const planAt = join(out, PLAN_FILE)
  let planIno = null
  try {
    const st = lstatSync(planAt)
    if (st.isFile()) planIno = st.ino
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const name of readdirSync(out)) {
    const match = name.match(PLAN_TEMP)
    if (!match) continue
    const file = join(out, name)
    let st
    try { st = lstatSync(file) } catch (error) { if (error?.code === 'ENOENT') continue; throw error }
    if (!st.isFile()) continue
    if ((planIno !== null && st.ino === planIno) || isDeadPid(Number(match[1]))) rmSync(file, { force: true })
  }
}

/** Atomically establishes the shared sharded-walk plan once via exclusive temp + hard link (`EEXIST` loses and verifies against the winner). */
function establishWalkPlan(out, want) {
  const planAt = join(out, PLAN_FILE)
  if (existsSync(planAt)) {
    checkWalkPlan(planAt, JSON.parse(readFileSync(planAt, 'utf8')), want)
    return
  }
  const tmp = `${planAt}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(want, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    try {
      linkSync(tmp, planAt)
      return
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  } finally {
    rmSync(tmp, { force: true })
  }
  checkWalkPlan(planAt, JSON.parse(readFileSync(planAt, 'utf8')), want)
}

function checkCoreForRelease(city, coreSha) {
  const cores = [city.buildings.coreSha256, city.buildings.serverCoreSha256].filter(Boolean)
  if (cores.length && !cores.includes(coreSha)) fail('that core is not one this release was built with')
}

function partMeta(city, walks, ordered, partKeys, [n, of], again) {
  const keysText = partKeys.length ? `${partKeys.join('\n')}\n` : ''
  return {
    meta: {
      version: 1,
      part: [n, of],
      city: city.inputs,
      inputs: walks,
      due: sha(`${ordered.join('\n')}\n`),
      keys: sha(keysText),
      count: partKeys.length,
      floors: partKeys.reduce((sum, key) => sum + city.routes.get(key).floors.length, 0),
      again,
    },
    keysText,
  }
}

function checkPartMeta(file, was, want, { checkAgain = true } = {}) {
  if (!was || typeof was !== 'object' || Array.isArray(was)) fail(`${file} cannot be read`)
  if (was.version !== 1 || !isDeepStrictEqual(was.part, want.part)) fail(`${file} is not part ${want.part[0]} of ${want.part[1]}`)
  stale(file, was.city, want.city)
  stale(file, was.inputs, want.inputs)
  if (was.due !== want.due) fail(`${file} was assigned from another due list`)
  if (was.keys !== want.keys || was.count !== want.count || was.floors !== want.floors) fail(`${file} does not match its assigned buildings`)
  if (!Number.isSafeInteger(was.again) || was.again < 0) fail(`${file} has an invalid reload count`)
  if (checkAgain && was.again !== want.again) fail(`${file} recorded again=${was.again}, expected ${want.again}`)
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function cleanTemps(dir) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) if (TEMP_FILE.test(name)) rmSync(join(dir, name), { force: true })
}

function checkAllowedFiles(dir, allowed, label) {
  for (const name of readdirSync(dir)) if (!allowed.has(name)) fail(`unexpected file ${name} in ${label}`)
}

/**
 * Checks existing walk evidence before resuming: refuses tampered or stale logs/summaries, cleans up orphan atomic-write
 * temps, and trims only an unsummarized torn trailing JSONL fragment left by a hard kill mid-write.
 */
function verifyBeforeResume(dir, expectedInputs, expectedKeys, routes, { label, allowedFiles }) {
  if (!existsSync(dir)) return
  cleanTemps(dir)
  checkAllowedFiles(dir, allowedFiles, label)
  const inputsAt = join(dir, 'inputs.json'), logAt = join(dir, 'walks.jsonl'), summaryAt = join(dir, 'summary.json')
  if (existsSync(inputsAt)) {
    const stood = JSON.parse(readFileSync(inputsAt, 'utf8'))
    if (!stood || typeof stood !== 'object' || Array.isArray(stood)) fail(`${label} inputs cannot be read`)
    stale(inputsAt, stood, expectedInputs)
  }
  const expectedSet = new Set(expectedKeys)
  const raw = existsSync(logAt) ? readFileSync(logAt, 'utf8') : ''
  const cut = raw.lastIndexOf('\n'), complete = cut === -1 ? '' : raw.slice(0, cut + 1), torn = cut !== raw.length - 1
  const completeLines = complete ? complete.slice(0, -1).split('\n') : []
  if (existsSync(summaryAt)) {
    const prev = JSON.parse(readFileSync(summaryAt, 'utf8'))
    if (!prev || typeof prev !== 'object' || Array.isArray(prev)) fail(`the summary of ${label} cannot be read`)
    stale(summaryAt, prev.inputs, expectedInputs)
    if (!Number.isSafeInteger(prev.walked) || !Number.isSafeInteger(prev.left) || !Number.isSafeInteger(prev.buildings) || prev.walked < 0 || prev.left < 0 || prev.walked + prev.left !== prev.buildings || prev.buildings !== expectedKeys.length) {
      fail(`the summary of ${label} does not match its assigned buildings`)
    }
    if (prev.left === 0) {
      if (torn || prev.log !== sha(raw) || completeLines.length !== prev.walked) fail(`the log of ${label} does not match its previous summary`)
    } else {
      if (completeLines.length < prev.walked) fail(`the log of ${label} is shorter than its previous summary`)
      const prefix = prev.walked ? `${completeLines.slice(0, prev.walked).join('\n')}\n` : ''
      if (prev.log !== sha(prefix)) fail(`the log of ${label} does not match its previous summary`)
    }
  }
  const seen = new Map(), digest = inputsDigest(expectedInputs)
  for (const line of completeLines) {
    const w = JSON.parse(line)
    seen.set(w.id, validateWalkRecord(w, expectedInputs, routes, seen, { expectedSet, digest, requireInputs: true, label }))
  }
  if (torn) {
    writeAtomic(logAt, complete)
    console.error(`${label}: trimmed torn trailing record from walks.jsonl (${completeLines.length} complete walks kept)`)
  }
}

/** One decision for every plan. Throws where the evidence cannot carry one. */
export async function decide(city, { out, core, fitter, pace = 'walk', again = null }) {
  parsePace(pace)
  if (again !== null && (!Number.isSafeInteger(again) || again < 1)) fail('--again must be at least 1')
  cleanPlanTemps(out)
  const { reasons, survey } = readRecords(city, out), due = toWalk(reasons), entries = walkEntries(out, { allowPlanTemp: existsSync(join(out, PLAN_FILE)) })
  let walks = null
  if (!due.length) {
    if (entries.unsharded || entries.parts.length || entries.hasPlan) fail(`walk evidence exists in ${out}, and every building is held already`)
  } else if (entries.parts.length || entries.hasPlan) {
    walks = await walkInputs({ held: city.held, core, routes: city.routeBytes, ways: city.wayBytes, pace })
    checkCoreForRelease(city, walks.core)
    const planAt = join(out, PLAN_FILE)
    if (!entries.hasPlan) fail(`${PLAN_FILE} is missing in ${out}`)
    const plan = JSON.parse(readFileSync(planAt, 'utf8'))
    const of = plan?.of
    if (!Number.isSafeInteger(of) || of < 1) fail(`${planAt} is invalid`)
    if (entries.parts.length !== of || entries.parts.some((p) => p.of !== of)) fail(`parts of the walks are missing or mismatched in ${out}`)
    const parts = walkPartitions(due, city.routes, of), ordered = parts.flat(), dueDigest = sha(`${ordered.join('\n')}\n`)
    checkWalkPlan(planAt, plan, { version: 1, of, again: again ?? plan.again, city: city.inputs, inputs: walks, due: dueDigest }, { checkAgain: again !== null })
    const byPart = new Map(entries.parts.map((p) => [p.n, p]))
    for (let n = 1; n <= of; n++) if (!byPart.has(n)) fail(`parts of the walks are missing in ${out}`)
    const seen = new Map(), shardAgain = again ?? plan.again
    for (let n = 1; n <= of; n++) {
      const name = `walks-${n}-of-${of}`, dir = join(out, name), partKeys = parts[n - 1], metaAt = join(dir, 'part.json')
      if (!existsSync(metaAt)) fail(`${name} has no part.json`)
      const was = JSON.parse(readFileSync(metaAt, 'utf8'))
      const { meta, keysText } = partMeta(city, walks, ordered, partKeys, [n, of], shardAgain ?? was?.again)
      checkPartMeta(metaAt, was, meta, { checkAgain: true })
      if (was.again < 1) fail(`${name}/part.json recorded again=${was.again}, expected at least 1`)
      if (was.again !== shardAgain) fail(`${name}/part.json recorded again=${was.again}, expected ${shardAgain}`)
      if (!partKeys.length) {
        const files = readdirSync(dir)
        if (files.length !== 1 || files[0] !== 'part.json') fail(`${name} has unexpected files for an empty part`)
        continue
      }
      checkAllowedFiles(dir, SHARDED_FILES, name)
      const keysAt = join(dir, 'to-walk.txt')
      if (!existsSync(keysAt) || readFileSync(keysAt, 'utf8') !== keysText) fail(`${name}/to-walk.txt does not match its assigned buildings`)
      if (!existsSync(join(dir, 'summary.json'))) fail(`${name} is incomplete: run walks --part ${n}/${of} first`)
      if (!existsSync(join(dir, 'inputs.json'))) fail(`${name} has no inputs.json`)
      const logAt = join(dir, 'walks.jsonl')
      const done = readWalks({
        inputs: JSON.parse(readFileSync(join(dir, 'inputs.json'), 'utf8')),
        log: existsSync(logAt) ? readFileSync(logAt, 'utf8') : '',
        summary: JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')),
      }, walks, city.routes, { expected: partKeys, again: shardAgain, label: name })
      for (const [key, held] of done) {
        if (seen.has(key)) fail(`${key} is in two walk parts`)
        seen.set(key, held)
      }
    }
    if (seen.size !== due.length) fail(`walk parts cover ${seen.size} of ${due.length} due buildings`)
    for (const key of due) {
      if (!seen.has(key)) fail(`${key} is not walked: run walks first`)
      if (seen.get(key)) reasons.get(key).push(seen.get(key))
    }
  } else {
    const dir = join(out, 'walks'), at = (name) => join(dir, name)
    if (existsSync(dir)) checkAllowedFiles(dir, UNSHARDED_FILES, 'walks')
    if (!existsSync(at('summary.json'))) fail(`${due.length} buildings are not walked: run walks first`)
    walks = await walkInputs({ held: city.held, core, routes: city.routeBytes, ways: city.wayBytes, pace })
    checkCoreForRelease(city, walks.core)
    if (!existsSync(at('inputs.json'))) fail('walks folder has no inputs.json')
    const orderedDue = walkPartitions(due, city.routes, 1)[0]
    const read = (name) => (existsSync(at(name)) ? readFileSync(at(name), 'utf8') : '')
    const done = readWalks({ inputs: JSON.parse(read('inputs.json')), log: read('walks.jsonl'), summary: JSON.parse(read('summary.json')) }, walks, city.routes, { expected: orderedDue, again })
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
  if (step === 'decide' && o.part !== undefined) fail('decide reads every part: omit --part')
  const city = await openEvidence(o)
  if (step === 'walls' || step === 'access') { console.log(record(step, city, { ...o, out })); return 0 }
  if (step === 'walks') {
    parsePace(o.pace)
    const due = toWalk(readRecords(city, out).reasons)
    if (!due.length) { console.log('every building is held already: nothing to walk'); return 0 }
    cleanPlanTemps(out)
    const entries = walkEntries(out, { allowPlanTemp: o.part !== undefined }), more = ['pace', 'seconds', 'again'].flatMap((name) => (o[name] ? [`--${name}`, o[name]] : []))
    if (o.part === undefined) {
      parseAgain(o.again, { fallback: 1, min: 0 })
      if (entries.parts.length || entries.hasPlan) fail(`sharded walks already exist in ${out}: pass --part or use another folder`)
      const walks = await walkInputs({ held: city.held, core: readFileSync(o.core), routes: city.routeBytes, ways: city.wayBytes, pace: o.pace })
      checkCoreForRelease(city, walks.core)
      const ordered = walkPartitions(due, city.routes, 1)[0]
      verifyBeforeResume(at('walks'), walks, ordered, city.routes, { label: 'walks', allowedFiles: UNSHARDED_FILES })
      writeFileSync(at('to-walk.txt'), due.join('\n') + '\n', { mode: 0o600 })
      const ran = spawnSync(process.execPath, [join(here, 'walk-buildings.mjs'), '--dist', o.dist, '--core', o.core, '--routes', o.routes, ...(o.ways === undefined ? [] : ['--ways', o.ways]), '--out', at('walks'), '--only', `@${at('to-walk.txt')}`, '--skip-done', ...more], { stdio: 'inherit' })
      return ran.status ?? 1
    }
    const [n, of] = parsePart(o.part), again = parseAgain(o.again, { fallback: 1, min: 1 })
    if (entries.unsharded) fail(`unsharded walks already exist in ${out}: omit --part or use another folder`)
    if (entries.parts.some((p) => p.of !== of)) fail(`walks in ${out} are already split into ${entries.parts[0].of} parts, not ${of}`)
    const walks = await walkInputs({ held: city.held, core: readFileSync(o.core), routes: city.routeBytes, ways: city.wayBytes, pace: o.pace })
    checkCoreForRelease(city, walks.core)
    // Extra parts are empty. Don't allocate them all for a single visit.
    const parts = walkPartitions(due, city.routes, Math.min(of, due.length)), ordered = parts.flat(), partKeys = parts[n - 1] ?? []
    const name = `walks-${n}-of-${of}`, dir = at(name), metaAt = join(dir, 'part.json'), keysAt = join(dir, 'to-walk.txt')
    const { meta, keysText } = partMeta(city, walks, ordered, partKeys, [n, of], again)
    establishWalkPlan(out, { version: 1, of, again, city: city.inputs, inputs: walks, due: meta.due })
    for (const sibling of entries.parts) {
      if (sibling.n === n) continue
      const sibMetaAt = join(at(sibling.name), 'part.json')
      if (!existsSync(sibMetaAt)) continue
      const sib = JSON.parse(readFileSync(sibMetaAt, 'utf8'))
      if (sib.inputs?.pace !== o.pace) fail(`part ${sibling.n}/${sibling.of} already used pace ${sib.inputs?.pace}, not ${o.pace}`)
      if (sib.again !== again) fail(`part ${sibling.n}/${sibling.of} already used --again ${sib.again}, not ${again}`)
      stale(sibMetaAt, sib.city, meta.city)
      stale(sibMetaAt, sib.inputs, meta.inputs)
      if (sib.due !== meta.due) fail(`${sibMetaAt} was assigned from another due list`)
    }
    cleanTemps(dir)
    if (existsSync(metaAt)) {
      checkPartMeta(metaAt, JSON.parse(readFileSync(metaAt, 'utf8')), meta)
      if (!partKeys.length) {
        const files = readdirSync(dir)
        if (files.length !== 1 || files[0] !== 'part.json') fail(`${name} has unexpected files for an empty part`)
        console.log(`${name}: 0 of ${ordered.length} buildings to walk (recorded already)`)
        return 0
      }
      if (existsSync(keysAt) && readFileSync(keysAt, 'utf8') !== keysText) fail(`${keysAt} does not match its assigned buildings`)
      verifyBeforeResume(dir, walks, partKeys, city.routes, { label: name, allowedFiles: SHARDED_FILES })
    } else {
      if (existsSync(dir) && readdirSync(dir).length) fail(`${dir} already exists without part.json: name another folder`)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeAtomic(metaAt, JSON.stringify(meta, null, 2) + '\n')
      if (!partKeys.length) {
        console.log(`${name}: 0 of ${ordered.length} buildings to walk`)
        return 0
      }
    }
    if (!existsSync(keysAt)) writeAtomic(keysAt, keysText)
    const ran = spawnSync(process.execPath, [join(here, 'walk-buildings.mjs'), '--dist', o.dist, '--core', o.core, '--routes', o.routes, ...(o.ways === undefined ? [] : ['--ways', o.ways]), '--out', dir, '--only', `@${keysAt}`, '--skip-done', ...more], { stdio: 'inherit' })
    return ran.status ?? 1
  }
  const decideAgain = o.again === undefined ? null : parseAgain(o.again, { min: 1 })
  const said = await decide(city, { out, fitter: o.fitter, core: readFileSync(o.core), pace: o.pace, again: decideAgain }), stays = (key) => !(key in said.held)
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
