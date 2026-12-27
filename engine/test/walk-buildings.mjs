// Walks somebody through the buildings of a built San Francisco (#2580): in from the street at the door, up every flight to the
// top landing, and back out to where they began. The built core and the release's own rules, landmarks, kerbs and marks, held as
// a shared world holds them (test/lib/city-core.mjs): every tile is checked against the manifest, comes round the player
// as they go, and is let go behind them. The page's own person walks (test/lib/walker.mjs). No GPU, no browser.
//
//   node heavy.mjs cpu --ram 1700 -- node test/walk-buildings.mjs --dist DIST --core CORE.wasm --routes ROUTES --out DIR
//     [--ways WAYS] [--core-sha256 HEX] [--only KEY,KEY|@FILE] [--skip-done] [--pace walk|jog] [--seconds 240] [--again 1]
//
// ROUTES is what `core/examples/fit_rooms.rs` printed for the plans in that build. An `open-yard` route there has its door on open
// ground, and its walk begins and ends at the kerb: WAYS has the way from its approach to that kerb, a line for each. DIR gets `walks.jsonl`, a line a building as
// it is done, and `summary.json`: run again with the same inputs, it goes on with those not done yet. After --seconds it starts no
// other building and says how many are left. test/keep-buildings.mjs decides from both files. --again walks the first few once more at the end, their tiles gone and come again.
// Ends 0 where every building is walked and passed, 1 where one is not, 3 where some are left.
//
// Not here: what only the page adds (furniture, doors that swing, cars and people), and how any of it looks.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { openCity } from './lib/city-core.mjs'
import { inputsDigest, recordDigest, sha, walkInputs } from './lib/walk-evidence.mjs'
import { openPlans, visit } from './lib/walker.mjs'

const { values: o } = parseArgs({ options: {
  dist: { type: 'string' }, core: { type: 'string' }, routes: { type: 'string' }, ways: { type: 'string' }, out: { type: 'string' }, 'core-sha256': { type: 'string' },
  only: { type: 'string' }, 'skip-done': { type: 'boolean' }, pace: { type: 'string', default: 'walk' }, seconds: { type: 'string', default: '240' }, again: { type: 'string', default: '1' },
} })
for (const name of ['dist', 'core', 'routes', 'out']) if (!o[name]) { console.error(`--${name} is needed: see the top of this file`); process.exit(2) }
if (!Number.isSafeInteger(Number(o.again)) || Number(o.again) < 0) { console.error('--again needs a count'); process.exit(2) }
const began = performance.now()
const missing = [o.dist, o.core, o.routes, o.ways].filter((path) => path !== undefined && !existsSync(path))
if (missing.length) { console.error(`not there: ${missing.join(', ')}`); process.exit(2) }
const coreBytes = readFileSync(o.core), routes = readFileSync(o.routes), ways = o.ways === undefined ? null : readFileSync(o.ways), out = resolve(o.out)
if (o['core-sha256'] && sha(coreBytes) !== o['core-sha256']) { console.error(`the core is ${sha(coreBytes)}, not ${o['core-sha256']}`); process.exit(2) }

const { core, stream, releaseLanding, tally, source, held } = await openCity(o.dist, coreBytes)

// (A whole city's keys do not fit on a command line: `@FILE` has one a line.)
const only = o.only?.startsWith('@') ? readFileSync(o.only.slice(1), 'utf8').trim().split('\n') : o.only?.split(',')
const plans = openPlans(routes.toString('utf8'), ways && ways.toString('utf8')), byId = new Map(plans.map((p) => [p.id, p])), wanted = only && new Set(only)
if (!plans.length) { console.error('no open building routes to check'); process.exit(2) }
for (const id of wanted ?? []) if (!byId.has(id)) { console.error(`no route for ${id}`); process.exit(2) }
const inputs = await walkInputs({ held, core: coreBytes, routes, ways, pace: o.pace }), digest = inputsDigest(inputs)
const writeAtomic = (file, text) => {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try { writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 }); renameSync(tmp, file) } finally { rmSync(tmp, { force: true }) }
}
mkdirSync(out, { recursive: true, mode: 0o700 })
const inputsAt = join(out, 'inputs.json'), walksAt = join(out, 'walks.jsonl')
if (existsSync(inputsAt) && readFileSync(inputsAt, 'utf8') !== JSON.stringify(inputs)) { console.error(`${out} holds walks of other inputs: name another folder`); process.exit(2) }
writeAtomic(inputsAt, JSON.stringify(inputs))
const existing = existsSync(walksAt) ? readFileSync(walksAt, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
if (existing.some((w) => w.inputs !== digest || w.proof !== recordDigest(inputs, w))) { console.error(`${out} holds walks of other inputs: name another folder`); process.exit(2) }
const done = new Map(existing.map((w) => [w.id, w]))
const asked = plans.filter((p) => !wanted || wanted.has(p.id)), todo = asked.filter((p) => wanted && !o['skip-done'] ? true : !done.has(p.id))
console.log(`${plans.length} buildings, ${todo.length} to walk at a ${o.pace}; release ${source.release.slice(0, 12)}, core ${inputs.core.slice(0, 12)}; ready in ${((performance.now() - began) / 1000).toFixed(1)} s`)

const say = (w) => {
  const s = w.stopped
  console.log(`${w.outcome === 'passed' ? 'ok  ' : 'FAIL'} ${w.id} ${w.floors} floors, up ${(w.climb / 10).toFixed(1)} m, ${(w.ticks / 60).toFixed(0)} s walked, ${w.ms} ms${s ? `: ${w.outcome} at ${s.stage}, top landing ${w.top}, feet ${s.feet ?? '-'} toward ${s.toward ?? '-'}, ${s.met ?? 'nothing met'} ${s.at ?? ''} kind ${s.kind ?? '-'}, headroom there ${s.headroom ?? '-'}` : w.cheats ? `: ${w.cheats}` : ''}`)
}
const walked = async (plan) => { const t0 = performance.now(), w = await visit(core, plan, { pace: o.pace, stream }), row = { ...w, ms: Math.round(performance.now() - t0) }; return { ...row, inputs: digest, proof: recordDigest(inputs, row) } }
const until = began + Number(o.seconds) * 1000
let left = 0
for (const plan of todo) {
  if (performance.now() > until) { left++; continue }
  const w = await walked(plan)
  done.set(w.id, w)
  appendFileSync(walksAt, JSON.stringify(w) + '\n', { mode: 0o600 })
  say(w)
}
// The same places once more. Require the landing to leave the core, then
// come back at the same height with exactly the same walk.
// Include results saved by earlier batches. A resumed check may otherwise
// pass without ever reloading the requested number of buildings.
const all = asked.map((p) => done.get(p.id)).filter(Boolean), again = []
for (const was of all.slice(0, left ? 0 : Number(o.again))) {
  const plan = byId.get(was.id), landing = plan.route[2]
  await stream(...landing)
  const here = core.bay_room_floor(...landing) === plan.floors[0]
  const wentAway = here && releaseLanding(landing)
  const w = await walked(plan)
  const returned = core.bay_room_floor(...landing) === plan.floors[0]
  const same = wentAway && returned && JSON.stringify([w.outcome, w.ticks, w.reached, w.settled, w.trod]) === JSON.stringify([was.outcome, was.ticks, was.reached, was.settled, was.trod])
  again.push({ id: was.id, here, wentAway, returned, same })
  console.log(`${same ? 'ok  ' : 'FAIL'} ${was.id} once more${wentAway && returned ? ', its tiles gone and come again' : ''}: ${same ? 'the same walk to the tick' : `${w.outcome} in ${w.ticks} ticks, was ${was.outcome} in ${was.ticks}`}`)
}
const outcomes = {}
for (const w of all) outcomes[w.outcome] = (outcomes[w.outcome] ?? 0) + 1
const passed = all.filter((w) => w.outcome === 'passed')
const summary = { inputs, log: sha(existsSync(walksAt) ? readFileSync(walksAt) : ''), buildings: asked.length, walked: all.length, left: asked.length - all.length, outcomes, upstairs: passed.filter((w) => w.floors > 1).length, tallest: Math.max(0, ...passed.map((w) => w.floors)), ticks: all.reduce((n, w) => n + w.ticks, 0), tiles: tally, wasmMB: Math.round(core.memory.buffer.byteLength / 1048576), again, stopped: all.filter((w) => w.outcome !== 'passed').map(({ id, outcome, floors, top, stopped, cheats }) => ({ id, outcome, floors, top, ...(stopped ? { stage: stopped.stage, feet: stopped.feet, toward: stopped.toward, met: stopped.met, at: stopped.at, kind: stopped.kind, headroom: stopped.headroom } : {}), ...(cheats ? { cheats } : {}) })) }
writeAtomic(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
console.log(`${passed.length} of ${all.length} walked passed (${JSON.stringify(outcomes)}), ${summary.upstairs} of them with stairs, tallest ${summary.tallest} floors; ${tally.came} tiles came, ${tally.went} went, ${tally.most} at most; ${summary.wasmMB} MB; ${((performance.now() - began) / 1000).toFixed(0)} s${summary.left ? `; ${summary.left} left, run it again` : ''}`)
process.exit(summary.left ? 3 : passed.length === all.length && again.every((a) => a.same) ? 0 : 1)
