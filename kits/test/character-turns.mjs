// Turning on foot (#1405): a sharp turn goes over one shoe. The player's own controller, motor and graph run in an
// empty street, and the drawn tread is followed from where it lands for as long as it touches the road.
//   1. An about-face at points all through the stride, walking and running, both ways round, level, uphill and downhill:
//      one shoe carries the body through it and stays where it stands, none goes under the road, and the body is round as
//      soon as it was.
//   2. The same from a standstill, from an eighth of a turn to a half, and the same turns go over a shoe at any frame rate.
//   3. Streets as they are: a surface with paint and ruts on it, a body that rides over the road as it runs downhill, and a
//      kerb, where a shoe turns only if it has room to, and stays on its own ground as the body steps up.
//   4. Motion Lab's own reading of the turn, at three frame rates, and every frame of a turn drawn twice at one moment.
//   5. The measure itself: shoes made to skate, along the road or a centimetre over it, are caught, and so is a body held
//      up, or lifted for three frames of a turn.
import assert from 'node:assert/strict'
import { stepCharacterAnim } from '../characters/character-anim.ts'
import { diagnose } from './motion/doctor.mjs'
import { replay } from './motion/replay.mjs'

const RIGS = ['style-c', 'resident-09-bike-messenger']
// A shoe is some 29 cm long. One that slides its own length reads as skating. The doctor calls 1.5 cm of sole a sink.
const SHOE = 29, SINK = 1.5
// A run may be off the ground as the key is pressed. From `LANDED` seconds on one shoe has to be down, and carry for `CARRIES`.
const LANDED = 0.06, CARRIES = 0.2, FRAME = 1.01 / 60
const angle = (a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a)))
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1]

/** From `at` on, for `span` seconds: the furthest a tread strays in one contact, the deepest sole, when it is round, the
 * longest one shoe stays down, and how high the lower one gets while the body turns. */
function turn(options, yaw, at, span, hooks) {
  const { trace } = replay({ scenario: 'reverse', fps: 60, ...options }, hooks), strays = new Map()
  let sink = 0, round = Infinity, carried = 0, air = 0
  const down = [0, 0], was = [-1, -1], step = 1 / trace.fps
  for (const f of trace.frames) {
    if (f.time < at - 0.02 || f.time >= at + span) continue
    f.shoes.forEach((shoe, k) => {
      sink = Math.max(sink, -shoe.heightCm)
      if (shoe.strayCm !== null) strays.set(k + '/' + shoe.landed, shoe.strayCm)
      down[k] = shoe.strayCm === null ? 0 : shoe.landed === was[k] ? down[k] + step : step
      was[k] = shoe.landed
      carried = Math.max(carried, down[k])
    })
    if (f.time > at + LANDED && f.time < at + 0.23) air = Math.max(air, Math.min(...f.shoes.map((shoe) => shoe.heightCm)))
    if (round === Infinity && angle(yaw - f.facing) < 0.35) round = f.time - at
  }
  return { stray: Math.max(0, ...strays.values()), sink, round, carried, air }
}
/** `straight`: the same start without a turn, for a run, which leaves the ground soon after its first push. */
function judge(what, turns, most, straight = { carried: CARRIES, air: 0 }) {
  const stray = turns.map((t) => t.stray), far = Math.max(...stray), mid = median(stray)
  const sink = Math.max(...turns.map((t) => t.sink)), round = Math.max(...turns.map((t) => t.round))
  const carried = Math.min(...turns.map((t) => t.carried)), air = Math.max(...turns.map((t) => t.air))
  console.log(`  ${what}: ${turns.length} turns, a shoe strays ${mid.toFixed(1)} cm, at most ${far.toFixed(1)}, sole under the road ${sink.toFixed(1)}, round by ${round.toFixed(2)} s, one shoe down for ${carried.toFixed(2)} s, the lower sole up to ${air.toFixed(1)} over it`)
  assert.ok(mid < most / 2 && far < most, `${what}: a shoe slid ${far.toFixed(1)} cm under a turning body (${mid.toFixed(1)} in the middle)`)
  assert.ok(sink < SINK, `${what}: a sole went ${sink.toFixed(1)} cm under the road`)
  assert.ok(round < 0.25, `${what}: the turn took ${round.toFixed(2)} s`)
  assert.ok(carried >= Math.min(CARRIES, straight.carried) - FRAME, `${what}: no shoe carried the body for more than ${carried.toFixed(2)} s`)
  assert.ok(air < straight.air + SINK, `${what}: both soles were ${air.toFixed(1)} cm over the road in the turn`)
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
  const straight = turn({ rig, segments: [[0.5, 0], [0.6, strength]] }, 0, 0.5, 0.35)
  console.log(`  (straight ahead: one shoe down for ${straight.carried.toFixed(2)} s, the lower sole up to ${straight.air.toFixed(1)} cm)`)
  // Somebody walking always has a shoe on the road.
  judge(`${rig}, off into a ${gait} from a standstill`, turns, SHOE / 2, gait === 'run' ? straight : undefined)
}

for (const deg of [30, 45]) {
  const over = [30, 60, 120].map((fps) => replay({ scenario: 'reverse', fps, segments: [[0.5, 0], [0.4, 1, deg * Math.PI / 180]] }).trace.frames.some((f) => f.pivot))
  assert.deepEqual(over, Array(3).fill(deg > 35), `setting off ${deg} degrees round goes over a shoe at 30, 60 and 120 Hz: ${over}`)
}
console.log('  setting off 45 degrees round goes over one shoe at 30, 60 and 120 Hz, 30 degrees does not')

judge('a painted, rutted hill', about('style-c', 1, { slope: 0.08, relief: 0.06 }, 4), SHOE)
for (const [what, road] of [['uphill', { slope: 0.12 }], ['downhill, riding over the road', { slope: -0.12, skip: 0.5 }], ['on a rutted road', { slope: 0.05, relief: 0.06 }], ['on a steep and badly rutted one', { slope: 0.12, relief: 0.12 }]]) {
  const { trace } = replay({ scenario: 'reverse', fps: 60, ...road, segments: [[0.5, 0], [1.6, 1], [0.8, 0]] })
  const strides = trace.frames.filter((f) => f.time > 0.3), sink = Math.max(...strides.flatMap((f) => f.shoes.map((s) => -s.heightCm)))
  const still = strides.filter((f) => f.time > 2.6), gap = Math.max(...still.map((f) => Math.max(...f.shoes.map((s) => s.heightCm))))
  console.log(`  a run and a stop ${what}: sole under the road ${sink.toFixed(1)} cm, over it at rest ${gap.toFixed(1)}`)
  assert.ok(sink < SINK, `a run and a stop ${what}: a sole went ${sink.toFixed(1)} cm under the road`)
  assert.ok(gap < SINK, `at rest ${what}: a shoe hangs ${gap.toFixed(1)} cm over the road`)
}

for (const [what, yaws, least] of [['beside', [Math.PI - 0.05], 48], ['over', [2.8, 2.2], 100]]) {
  let turns = 0, all = 0, deep = 0
  for (const rig of RIGS) for (const strength of [0.32, 1]) for (let kerb = 696; kerb <= 704; kerb++) for (const yaw of yaws.flatMap((a) => [a, -a])) {
    const { trace } = replay({ rig, scenario: 'reverse', fps: 60, kerb, segments: [[0.5, 0], [88 / 60, strength], [0.5, strength, yaw]] })
    const over = trace.frames.filter((f) => f.held >= 0)
    all++
    turns += over.length > 0
    deep = Math.max(deep, ...over.map((f) => -f.shoes[f.held].heightCm))
  }
  console.log(`  ${what} a kerb: ${turns} of ${all} turns go over a shoe, which is at most ${deep.toFixed(1)} cm in the ground`)
  assert.ok(turns > least && deep < SINK, `${what} a kerb the shoe of ${turns} turns went ${deep.toFixed(1)} cm into the ground`)
}

for (const fps of [30, 60, 120]) assert.deepEqual(diagnose(replay({ scenario: 'reverse', fps }).trace).findings, [], `Motion Lab's about-face at ${fps} Hz`)
console.log('  Motion Lab finds nothing in its about-face at 30, 60 and 120 Hz')

{
  let moved = 0
  const twice = { draw({ inst, p, origin, t }) {
    const was = inst.currJoints.slice()
    stepCharacterAnim(inst, p, origin, t)
    for (let i = 12; i < was.length; i += 16) moved = Math.max(moved, 10 * Math.hypot(was[i] - inst.currJoints[i], was[i+1] - inst.currJoints[i+1], was[i+2] - inst.currJoints[i+2]))
  } }
  for (const rig of RIGS) for (const fps of [30, 60]) for (const slope of [0, -0.12]) for (const strength of [0.32, 1]) for (const after of [40, 44, 51]) {
    replay({ rig, scenario: 'reverse', fps, slope, segments: [[0.5, 0], [after / 30, strength], [0.5, strength, 0.05 - Math.PI]] }, twice)
  }
  assert.ok(moved < 0.1, `a turn drawn twice at one moment moves a joint ${moved.toFixed(1)} cm`)
  console.log('  48 turns, each frame drawn twice at one moment, are the same pictures')
}

const skates = turn({ segments: [[0.5, 0], [1.2, 1], [0.6, 1, 3]] }, 3, 1.7, 0.3, { draw({ inst, t }) {
  if (t >= 1.7) for (let i = 12; i < inst.currJoints.length; i += 16) inst.currJoints[i] += (t - 1.7) * 30
} })
assert.ok(skates.stray > SHOE, `a body made to skate strays only ${skates.stray.toFixed(1)} cm`)
// The same a centimetre over the road, where no one point of the tread stays on it for long, and held up out of reach of it.
const lifted = (up, aside) => turn({ segments: [[0.5, 0], [1.2, 0.32], [0.6, 0.32, 3]] }, 3, 1.7, 0.3, { draw({ inst, t }) {
  if (t >= 1.7) for (let i = 12; i < inst.currJoints.length; i += 16) {
    inst.currJoints[i] += (t - 1.7) * aside
    inst.currJoints[i+1] += up * (0.7 + 0.3 * Math.sin(t * 90))
  }
} })
const hovers = lifted(0.1, 28), floats = lifted(0.4, 0)
assert.ok(hovers.stray > SHOE, `a body made to skate a centimetre up strays only ${hovers.stray.toFixed(1)} cm`)
assert.ok(floats.air > SINK && floats.carried < CARRIES, 'a body held up off the road passes for one that stands')
// Three frames of a walk off the road, with a shoe down for long enough after them.
const hops = turn({ segments: [[0.5, 0], [0.6, 0.32, 177 * Math.PI / 180]] }, 177 * Math.PI / 180, 0.5, 0.35, { draw({ inst, t }) {
  const frame = Math.round(t * 60)
  if (frame >= 34 && frame <= 36) for (let i = 13; i < inst.currJoints.length; i += 16) inst.currJoints[i] += 0.3
} })
assert.throws(() => judge('(lifted for three frames)', [hops], SHOE / 2), /both soles were/, 'a walk lifted off the road for three frames passes')
console.log('character-turns: ok')
