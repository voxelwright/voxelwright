// Bodies asleep with nothing under them (#370), outside the core: when the mover asks after them and what a soak
// makes of the answer. No browser.
//
//   - sleep-watch.ts: the mover asks all of it once as a scene comes to rest, and otherwise a bounded look at most
//     twice a second, on every path. (At 18880400 it asked the whole on every step while nothing moved: with the
//     world alight or water running that is every frame, 600 whole looks in the ten seconds below.)
//   - soak-faults.mjs: one `asleep_unsupported` anomaly fails a soak, and drive-soak.mjs and chaos-soak.mjs both put
//     it to their verdict. (At 18880400 both passed `checkAnomalies: false` and nothing read the kind.)
//
//   node test/sleep-watch.mjs
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { LOOK_EVERY_MS, SLEEPERS_A_LOOK, sleepWatch } from '../page/sleep-watch.ts'
import { SOAK_FAULTS, soakFaults } from './soak-faults.mjs'

const check = (what, run) => { run(); console.log(`ok   ${what}`) }
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')

/** What a watch says over so many seconds of frames at 60 a second, `busy` told for each. */
const looks = (seconds, busy) => {
  const look = sleepWatch(), said = []
  for (let frame = 0; frame < seconds * 60; frame++) { const what = look(busy(frame / 60), frame * 1000 / 60); if (what) said.push(what) }
  return said
}

check('nothing moving but the world alight: a bounded look at most twice a second, never the whole', () => {
  const said = looks(10, () => false)
  assert.ok(said.length <= 10 * 1000 / LOOK_EVERY_MS + 1, `${said.length} looks in ten seconds`)
  assert.ok(said.length >= 10 * 1000 / LOOK_EVERY_MS - 1, `it still looks (${said.length} in ten seconds)`)
  assert.ok(said.every((what) => what === 'some'), `only bounded looks: ${[...new Set(said)]}`)
})

check('while things move: a bounded look at most twice a second', () => {
  const said = looks(10, () => true)
  assert.ok(said.length <= 10 * 1000 / LOOK_EVERY_MS + 1 && said.every((what) => what === 'some'), `${said.length} looks`)
})

check('as a scene comes to rest: the whole of it, once, whenever it was last asked', () => {
  const said = looks(10, (t) => t < 2.01 || (t >= 6 && t < 6.5))
  assert.equal(said.filter((what) => what === 'all').length, 2, `the whole at each coming to rest: ${said}`)
  const look = sleepWatch()
  assert.equal(look(true, 0), 'some')
  assert.equal(look(true, 10), null)
  assert.equal(look(false, 20), 'all', 'asked a moment before, and all the same')
  assert.equal(look(false, 30), null)
})

check('a look is of a bounded number of sleepers', () => assert.ok(SLEEPERS_A_LOOK > 0 && SLEEPERS_A_LOOK <= 64))

check('one body asleep with nothing under it fails a soak', () => {
  const quiet = () => {}
  assert.deepEqual(SOAK_FAULTS.map((f) => f.kind), ['asleep_unsupported'])
  for (const none of [undefined, null, {}, { asleep_unsupported: 0 }, { frame_stall: 89, vehicle_overlap: 13 }]) {
    const judged = soakFaults(none, quiet)
    assert.ok(judged.ok && judged.failures.length === 0 && judged.checks.length === 1, JSON.stringify(none))
  }
  for (const n of [1, 163]) {
    const judged = soakFaults({ frame_stall: 3, asleep_unsupported: n }, quiet)
    assert.equal(judged.ok, false)
    assert.equal(judged.failures.length, 1)
    assert.match(judged.failures[0], new RegExp(`asleep_unsupported ${n}\\b`))
  }
  const said = []
  soakFaults({ asleep_unsupported: 2 }, (line) => said.push(line))
  assert.match(said[0], /^\s+FAIL nothing sleeps with nothing under it/)
})

check('drive-soak and chaos-soak both put it to their verdict', () => {
  for (const file of ['drive-soak.mjs', 'chaos-soak.mjs']) {
    const source = read(file)
    assert.match(source, /import \{ soakFaults \} from '\.\/soak-faults\.mjs'/, `${file} reads soak-faults.mjs`)
    const judged = source.match(/const faults = soakFaults\((recorded\.anomaliesByKind|byKind)\)/)
    assert.ok(judged, `${file} judges what the recorder filed by kind`)
    const after = source.slice(judged.index)
    assert.match(after, /faults\.failures/, `${file} adds its failures to the run's`)
    assert.match(after, /verdict\.ok = false|&& faults\.ok/, `${file} fails the run on them`)
    assert.match(after.slice(0, after.indexOf('finally')), /return \{[^}]*\bok\b/, `${file} returns that verdict`)
  }
})

check('the mover asks by the watch, and a bounded look where the core has one', () => {
  const source = read('../page/mover.ts')
  assert.match(source, /const look = sleepWatch\(\)/)
  assert.match(source, /core\.bodies_asleep_unsupported_some\(SLEEPERS_A_LOOK\)/)
  assert.doesNotMatch(source, /unsupportedAskedAt/, 'no second throttle beside the watch')
})

console.log('sleep-watch: all ok')
