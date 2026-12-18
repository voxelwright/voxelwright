// Act 0's pace without a GPU (#1972): in a scripted first-time run no more than 10 s pass with nothing for the player
// to decide. The run is the real features/intro.ts over a stand-in street (test/intro-sim.mjs), so the timeline is
// what the chase does, not a list written beside it.
//
//   node test/intro-pacing.mjs
//
// It covers from the wheel ('handover') to the clean escape ('clear'). The unpursued drive to Mack's after that is
// longer than 10 s and is not judged: its answer, the run for the closing shutter, is a trial behind a switch.
// What it cannot say: whether a decision is a good one, or is seen in time in the picture.
import { attentive, playIntro } from './intro-sim.mjs'

const MOST_S = 10
/** What opens something to decide, and what settles it. One that nothing settles is the moment it happens, no more. */
const OPENS = {
  barricade: ['smash', 'threaded'], gate: ['smash', 'threaded'],
  flank: ['squeeze', 'broke', 'boxed'], squeeze: ['box', 'broke', 'boxed'], box: ['broke', 'boxed'],
  pincer: ['ramp'], ramp: [], bend: [], cutoff: ['downtown'], downtown: ['boost'], boost: [], turn: [],
  // The set pieces' own (intro/set-pieces.ts), when they are in the run.
  drop: [], through: [], jump: [], print: [],
  // Out of sight: whether to stay put is decided until the sweep ends or a cruiser sees the car.
  lost: ['clear', 'flank'],
}
/** An obstacle is laid up to 325 m off. It is a thing to decide only from where its prompt shows, this long before. */
const SEEN_S = 4

/** The longest stretch with nothing to decide, from the wheel to the escape (or the run's end): seconds, and where. */
export function longestWait(events) {
  const from = events.find((e) => e.kind === 'handover')?.t ?? 0, to = events.find((e) => e.kind === 'clear')?.t ?? events.at(-1).t
  const open = [[from, from]]
  const settled = new Set()
  for (const [i, e] of events.entries()) {
    const by = OPENS[e.kind]
    if (!by || e.t < from || e.t > to) continue
    const j = events.findIndex((x, k) => k > i && !settled.has(k) && by.includes(x.kind) && (!['barricade', 'gate'].includes(e.kind) || !x.note || x.note === e.kind))
    const end = j < 0 ? e.t : events[j].t
    if (j >= 0 && ['barricade', 'gate'].includes(e.kind)) settled.add(j)
    open.push([['barricade', 'gate'].includes(e.kind) ? Math.max(e.t, end - SEEN_S) : e.t, end])
  }
  open.push([to, to])
  open.sort((a, b) => a[0] - b[0])
  let worst = { wait: 0, from, to: from }, last = from
  for (const [a, b] of open) { if (a - last > worst.wait) worst = { wait: a - last, from: last, to: a }; last = Math.max(last, b) }
  return worst
}

// The same driver on the chase as it was at 930fb57e6, before the beats: recorded with
//   INTRO_ROOT=<that checkout> (test/intro-sim.mjs). One barricade, then 52 s to the cut-in.
const BEFORE = [[0.03, 'begun'], [0.03, 'handover'], [0.07, 'barricade'], [55.8, 'cutoff'], [57, 'call'], [57, 'downtown'], [57, 'left the route'], [58.07, 'boost'], [77.27, 'hide'], [89.4, 'lost'], [97.4, 'clear']].map(([t, kind]) => ({ t, kind }))

let passed = 0
const failures = []
const check = (ok, what) => { if (ok) { passed++; console.log(`  ok  ${what}`) } else { failures.push(what); console.log(`  FAIL ${what}`) } }
const say = (w) => `${w.wait.toFixed(1)} s with nothing to decide, ${w.from.toFixed(0)} to ${w.to.toFixed(0)} s`

const before = longestWait(BEFORE)
check(before.wait > MOST_S, `the chase before the beats fails (${say(before)})`)
for (const [name, opts] of [['a first-time player', {}], ['a quick one', { late: 0.6 }], ['a careful one, at 76 mph', { cruise: 34 }]]) {
  const run = await playIntro({ driver: attentive(opts), hidden: (c) => c.s > 46_500, until: (s) => s.events.some((e) => e.kind === 'clear' || e.kind === 'retry'), most: 160 })
  const w = longestWait(run.events), bridge = run.events.filter((e) => ['barricade', 'gate', 'flank', 'pincer'].includes(e.kind) && e.s < 3292)
  check(run.events.some((e) => e.kind === 'clear') && w.wait <= MOST_S, `${name} never waits over ${MOST_S} s (${say(w)})`)
  check(new Set(bridge.map((e) => e.kind)).size >= 3, `${name} meets at least three kinds of thing on the bridge (${bridge.map((e) => `${e.kind} ${e.t.toFixed(0)} s`).join(', ')})`)
}

console.log(failures.length ? `intro-pacing: ${failures.length} failed, ${passed} passed` : `intro-pacing: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
