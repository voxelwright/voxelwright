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
import { longestWait } from './lib/longest-wait.mjs'

const MOST_S = 10

// The same driver on the chase as it was at 930fb57e6, before the beats: recorded with
//   INTRO_ROOT=<that checkout> (test/intro-sim.mjs). One barricade, then 52 s to the cut-in.
const BEFORE = [[0.03, 'begun'], [0.03, 'handover'], [0.07, 'barricade'], [55.8, 'cutoff'], [57, 'call'], [57, 'downtown'], [57, 'left the route'], [58.07, 'boost'], [77.27, 'hide'], [89.4, 'lost'], [97.4, 'clear']].map(([t, kind]) => ({ t, kind }))

let passed = 0
const failures = []
const check = (ok, what) => { if (ok) { passed++; console.log(`  ok  ${what}`) } else { failures.push(what); console.log(`  FAIL ${what}`) } }
const say = (w) => `${w.wait.toFixed(1)} s with nothing to decide, ${w.from.toFixed(0)} to ${w.to.toFixed(0)} s`

const before = longestWait(BEFORE)
check(before.wait > MOST_S, `the chase before the beats fails (${say(before)})`)
// A minute of streets with the police on the car and nothing new is not a minute of deciding.
const wander = longestWait([[0, 'handover'], [4, 'hide'], [64, 'lost'], [72, 'clear']].map(([t, kind]) => ({ t, kind })))
check(wander.wait > MOST_S, `a minute of hiding in which nothing happens is a wait (${say(wander)})`)
for (const [name, opts] of [['a first-time player', {}], ['a quick one', { late: 0.6 }], ['a careful one, at 76 mph', { cruise: 34 }]]) {
  const run = await playIntro({ driver: attentive(opts), hidden: (c) => c.s > 46_500, until: (s) => s.events.some((e) => e.kind === 'clear' || e.kind === 'retry'), most: 160 })
  const w = longestWait(run.events), bridge = run.events.filter((e) => ['barricade', 'gate', 'flank', 'pincer'].includes(e.kind) && e.s < 3292)
  check(run.events.some((e) => e.kind === 'clear') && w.wait <= MOST_S, `${name} never waits over ${MOST_S} s (${say(w)})`)
  check(new Set(bridge.map((e) => e.kind)).size >= 3, `${name} meets at least three kinds of thing on the bridge (${bridge.map((e) => `${e.kind} ${e.t.toFixed(0)} s`).join(', ')})`)
}

console.log(failures.length ? `intro-pacing: ${failures.length} failed, ${passed} passed` : `intro-pacing: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
