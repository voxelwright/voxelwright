// Turning on foot (#1405): a sharp turn goes over one shoe. The player's own controller, motor and graph run in an
// empty street, and the drawn tread is followed from where it lands for as long as it touches the road.
//   1. An about-face at points all through the stride, walking and running, both ways round, level, uphill and downhill:
//      a shoe on the road stays where it stands, none goes under it, and the body is round as soon as it was.
//   2. The same from a standstill, from an eighth of a turn to a half.
//   3. Streets as they are: a surface with paint and ruts on it, and a body that rides over the road as it runs downhill.
//   4. Motion Lab's own reading of the turn, at three frame rates.
//   5. The measure itself: a shoe made to skate is caught.
import assert from 'node:assert/strict'
import { diagnose } from './motion/doctor.mjs'
import { replay } from './motion/replay.mjs'

const RIGS = ['style-c', 'resident-09-bike-messenger']
// A shoe is some 29 cm long. One that slides its own length reads as skating. The doctor calls 1.5 cm of sole a sink.
const SHOE = 29, SINK = 1.5
const angle = (a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a)))
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1]

/** From `at` on, for `span` seconds: the furthest a tread strays in one contact, the deepest sole, and when it is round. */
function turn(options, yaw, at, span, hooks) {
  const { trace } = replay({ scenario: 'reverse', fps: 60, ...options }, hooks), strays = new Map()
  let sink = 0, round = Infinity
  for (const f of trace.frames) {
    if (f.time < at - 0.02 || f.time >= at + span) continue
    f.shoes.forEach((shoe, k) => {
      sink = Math.max(sink, -shoe.heightCm)
      if (shoe.strayCm !== null) strays.set(k + '/' + shoe.landed, shoe.strayCm)
    })
    if (round === Infinity && angle(yaw - f.facing) < 0.35) round = f.time - at
  }
  return { stray: Math.max(0, ...strays.values()), sink, round }
}
function judge(what, turns, most) {
  const stray = turns.map((t) => t.stray), far = Math.max(...stray), mid = median(stray)
  const sink = Math.max(...turns.map((t) => t.sink)), round = Math.max(...turns.map((t) => t.round))
  console.log(`  ${what}: ${turns.length} turns, a shoe strays ${mid.toFixed(1)} cm, at most ${far.toFixed(1)}, sole under the road ${sink.toFixed(1)}, round by ${round.toFixed(2)} s`)
  assert.ok(mid < most / 2 && far < most, `${what}: a shoe slid ${far.toFixed(1)} cm under a turning body (${mid.toFixed(1)} in the middle)`)
  assert.ok(sink < SINK, `${what}: a sole went ${sink.toFixed(1)} cm under the road`)
  assert.ok(round < 0.25, `${what}: the turn took ${round.toFixed(2)} s`)
}
const about = (rig, strength, road, points = 6) => [1, -1].flatMap((way) => Array.from({ length: points }, (_, k) => {
  const after = 1.2 + k * 0.65 / points, yaw = way * (Math.PI - 0.05)
  return turn({ rig, ...road, segments: [[0.5, 0], [after, strength], [0.6, strength, yaw]] }, yaw, 0.5 + after, 0.3)
}))

for (const rig of RIGS) for (const [gait, strength] of [['walking', 0.32], ['running', 1]]) {
  for (const [where, slope] of [['level', 0], ['uphill', 0.12], ['downhill', -0.12]]) judge(`${rig}, about-face ${gait} ${where}`, about(rig, strength, { slope }), SHOE)
}

for (const rig of RIGS) for (const [gait, strength] of [['walk', 0.32], ['run', 1]]) {
  const turns = [0, 0.12].flatMap((slope) => [45, 90, 135, 177].flatMap((deg) => [1, -1].map((way) => {
    const yaw = way * deg * Math.PI / 180
    return turn({ rig, slope, segments: [[0.5, 0], [0.6, strength, yaw]] }, yaw, 0.5, 0.35)
  })))
  judge(`${rig}, off into a ${gait} from a standstill`, turns, SHOE / 2)
}

judge('a painted, rutted hill', about('style-c', 1, { slope: 0.08, relief: 0.06 }, 4), SHOE)
for (const [what, road] of [['uphill', { slope: 0.12 }], ['downhill, riding over the road', { slope: -0.12, skip: 0.5 }], ['on a rutted road', { slope: 0.05, relief: 0.06 }]]) {
  const { trace } = replay({ scenario: 'reverse', fps: 60, ...road, segments: [[0.5, 0], [1.6, 1], [0.8, 0]] })
  const strides = trace.frames.filter((f) => f.time > 0.3), sink = Math.max(...strides.flatMap((f) => f.shoes.map((s) => -s.heightCm)))
  const still = strides.filter((f) => f.time > 2.6), gap = Math.max(...still.map((f) => Math.max(...f.shoes.map((s) => s.heightCm))))
  console.log(`  a run and a stop ${what}: sole under the road ${sink.toFixed(1)} cm, over it at rest ${gap.toFixed(1)}`)
  assert.ok(sink < SINK, `a run and a stop ${what}: a sole went ${sink.toFixed(1)} cm under the road`)
  assert.ok(gap < SINK, `at rest ${what}: a shoe hangs ${gap.toFixed(1)} cm over the road`)
}

for (const fps of [30, 60, 120]) assert.deepEqual(diagnose(replay({ scenario: 'reverse', fps }).trace).findings, [], `Motion Lab's about-face at ${fps} Hz`)
console.log('  Motion Lab finds nothing in its about-face at 30, 60 and 120 Hz')

const skates = turn({ segments: [[0.5, 0], [1.2, 1], [0.6, 1, 3]] }, 3, 1.7, 0.3, { draw({ inst, t }) {
  if (t >= 1.7) for (let i = 12; i < inst.currJoints.length; i += 16) inst.currJoints[i] += (t - 1.7) * 30
} })
assert.ok(skates.stray > SHOE, `a body made to skate strays only ${skates.stray.toFixed(1)} cm`)
console.log('character-turns: ok')
