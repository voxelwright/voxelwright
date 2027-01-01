/** The longest push-off from rest (seconds): a body in the air that long rises 5 cm, about what a running stride takes it. */
const FLIGHT = 0.2
// Turning on foot (#1405): a sharp turn is stepped round, from shoe to shoe. The player's own controller, motor and graph
// run in an empty street, the drawn tread is followed from where it lands for as long as it touches the road, and the pose
// is read beside it: a shoe that never slides is no good if the legs cross or the body squats to hold it there.
//   1. An about-face at points all through the stride, walking and running, both ways round, level, uphill and downhill:
//      each shoe stays where it stands, none goes under the road, the body is not left in the air for longer than its
//      own gait leaves it, the legs keep their own sides, hips and knees stay near the gait's own heights, no foot snaps
//      across, and the body is round as soon as it was.
//   2. The same from a standstill, from an eighth of a turn to a half, and the same turns step round at any frame rate.
//   3. Streets as they are: a surface with paint and ruts on it, a body that rides over the road as it brakes uphill, and a
//      kerb, where a shoe turns only if it has room to, and stays on its own ground as the body steps up.
//   4. Motion Lab's own reading of the turn, at three frame rates, and every frame of a turn drawn twice at one moment.
//   5. The measure itself: shoes made to skate, along the road or a centimetre over it, are caught, and so are a body held
//      up, or lifted for three frames of a turn, legs that cross and a body that squats.
//
// These are the graph's turns, which a player's body makes until the motion set is on it (#2498). That body runs through
// its turns as they were recorded (character-moves.mjs), on a motor that brakes and picks up as a runner does. The graph's
// step from shoe to shoe was made for a run that turned within a tenth of a second, so here it is held to it at a walk.
import assert from 'node:assert/strict'
import { sampleClipPose, stepCharacterAnim } from '../characters/character-anim.ts'
import { forwardKinematics, limbRigFor } from '../characters/character-ik.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { file, player, roster } from './motion/cast.mjs'
import { course } from './motion/course.mjs'
import { diagnose } from './motion/doctor.mjs'
import { replay } from './motion/replay.mjs'

const RIGS = ['style-c', 'resident-09-bike-messenger']
// A shoe is some 29 cm long. One that slides its own length reads as skating. The doctor calls 1.5 cm of sole a sink.
const SHOE = 29, SINK = 1.5
// A run may be off the ground as the key is pressed, and a stride later it is again. `LANDED` seconds on, a turn is under way.
const LANDED = 0.06, FRAME = 1.01 / 60
// How much lower the hips may go than the gait takes them, and how much higher a knee may come (cm), and the fastest a
// foot is carried through the world (m/s): pushing off into a run takes it to 16.
const SQUAT = 5, MARCH = 7, SNAP = 18
// How far both ankles may be left behind the hips on the way out (cm). A steady run has 14, and one that looked to a blind
// judge like a fall had 36. A walk goes over its shoe slowly: at 28 the same judge still took it over the build before.
const BEHIND = { walk: 30, run: 20 }
// A run from rest pushes off the shoe behind while the other goes out ahead: this long after the key, the ankles are this
// far apart on the way out (seconds, cm). Pushing off the wrong one, the legs pass each other and are some 5 cm apart.
const PUSHED = 0.133, PARTED = 20
// How far the heel of the shoe on the road is up while the body turns over it, in the middle of all frames (degrees). At 23
// to 31 a blind judge twice saw the shoe tip onto its toe.
const TIPPED = 21
const angle = (a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a)))
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1]

/** The legs of one drawn frame, in cm: how far apart the ankles are across the hips (less than nothing: crossed), how high
 * the hips are, how far the higher knee is under them, where each toe is in the world, and how far the body has left the
 * foot in front behind it on the way to `yaw`, and how far apart the ankles are along that way. */
function legs({ inst, origin }, yaw) {
  const rig = limbRigFor(inst.asset), w = inst.worldMats, m = inst.model, at = (b) => [w[b*16+12], w[b*16+13], w[b*16+14]]
  const [hipL, kneeL, ankleL] = rig.legL.map(at), [hipR, kneeR, ankleR] = rig.legR.map(at), ax = hipL[0] - hipR[0], az = hipL[2] - hipR[2]
  const along = ([x, , z]) => 10 * ((m[0]*x + m[8]*z) * Math.sin(yaw) - (m[2]*x + m[10]*z) * Math.cos(yaw))
  // The heel of the lower shoe, over where it is with the sole flat.
  const [toe, ankle, rest] = w[rig.toeL * 16 + 13] < w[rig.toeR * 16 + 13] ? [at(rig.toeL), ankleL, rig.ankleLY - rig.toeLY] : [at(rig.toeR), ankleR, rig.ankleRY - rig.toeRY]
  const long = Math.hypot(...toe.map((v, k) => v - ankle[k]))
  return {
    tips: (Math.asin((ankle[1] - toe[1]) / long) - Math.asin(Math.min(1, rest / long))) * 180 / Math.PI,
    parted: Math.abs(along(ankleL) - along(ankleR)),
    apart: 10 * ((ankleL[0] - ankleR[0]) * ax + (ankleL[2] - ankleR[2]) * az) / Math.hypot(ax, az),
    behind: Math.min(...[ankleL, ankleR].map((ankle) => {
      const dx = ankle[0] - (hipL[0] + hipR[0]) / 2, dz = ankle[2] - (hipL[2] + hipR[2]) / 2
      return -10 * ((m[0]*dx + m[8]*dz) * Math.sin(yaw) - (m[2]*dx + m[10]*dz) * Math.cos(yaw))
    })),
    hips: 5 * (hipL[1] + hipR[1]), knee: 10 * Math.min(hipL[1] - kneeL[1], hipR[1] - kneeR[1]),
    toes: [rig.toeL, rig.toeR].map(at).map(([x, y, z]) => [0, 1, 2].map((k) => m[k]*x + m[4+k]*y + m[8+k]*z + m[12+k] + origin[k])),
  }
}

/** From `at` on, for `span` seconds: the furthest a tread strays in one contact, past what it had when the key was
 * pressed, the deepest sole, when it is round, how
 * high the lower sole gets while the body turns and the longest that both are off the road, and the pose's own limits. */
function turn(options, yaw, at, span, hooks) {
  const poses = []
  const { trace } = replay({ scenario: 'reverse', fps: 60, ...options }, { ...hooks, draw(state) { hooks?.draw?.(state); poses.push(legs(state, yaw)) } })
  const strays = new Map(), before = new Map(), step = 1 / trace.fps
  const out = { stray: 0, sink: 0, round: Infinity, air: 0, high: 0, off: 0, apart: Infinity, hips: Infinity, knee: Infinity, fast: 0, behind: -Infinity, parted: Infinity, tips: [] }
  let off = 0
  trace.frames.forEach((f, i) => {
    if (f.time < at - 0.02) f.shoes.forEach((shoe, k) => before.set(k + '/' + shoe.landed, shoe.strayCm ?? 0))
    if (f.time < at - 0.02 || f.time >= at + span) return
    const lower = Math.min(...f.shoes.map((shoe) => shoe.heightCm)), pose = poses[i]
    f.shoes.forEach((shoe, k) => {
      out.sink = Math.max(out.sink, -shoe.heightCm)
      if (shoe.strayCm !== null) strays.set(k + '/' + shoe.landed, shoe.strayCm - (before.get(k + '/' + shoe.landed) ?? 0))
      out.fast = Math.max(out.fast, Math.hypot(...pose.toes[k].map((v, j) => v - poses[i - 1].toes[k][j])) / step / 10)
    })
    off = lower > SINK ? off + step : 0
    out.off = Math.max(out.off, off)
    out.high = Math.max(out.high, lower)
    if (f.time > at + LANDED && f.time < at + 0.23) {
      out.air = Math.max(out.air, lower)
      out.tips.push(pose.tips)
    }
    out.behind = Math.max(out.behind, pose.behind)
    if (Math.abs(f.time - at - PUSHED) < step / 2) out.parted = pose.parted
    for (const key of ['apart', 'hips', 'knee']) out[key] = Math.min(out[key], pose[key])
    if (out.round === Infinity && angle(yaw - f.facing) < 0.35) out.round = f.time - at
  })
  return { ...out, stray: Math.max(0, ...strays.values()) }
}
/** `straight`: the same gait without a turn. */
function judge(what, turns, straight) {
  const stray = turns.map((t) => t.stray), far = Math.max(...stray), mid = median(stray)
  const worst = (key, pick = Math.max) => pick(...turns.map((t) => t[key]))
  const sink = worst('sink'), round = worst('round'), air = worst('air'), off = worst('off'), fast = worst('fast'), behind = worst('behind'), apart = worst('apart', Math.min)
  const squat = straight.hips - worst('hips', Math.min), march = straight.knee - worst('knee', Math.min)
  console.log(`  ${what}: ${turns.length} turns, a shoe strays ${mid.toFixed(1)} cm, at most ${far.toFixed(1)}, sole under the road ${sink.toFixed(1)}, off it for ${off.toFixed(2)} s, up to ${air.toFixed(1)}`)
  console.log(`    ankles ${apart.toFixed(1)} cm apart or more, hips ${squat.toFixed(1)} under the gait's lowest, a knee ${march.toFixed(1)} over its highest, both feet up to ${behind.toFixed(1)} behind them, a foot at ${fast.toFixed(1)} m/s, round by ${round.toFixed(2)} s`)
  assert.ok(mid < SHOE / 2 && far < SHOE, `${what}: a shoe slid ${far.toFixed(1)} cm under a turning body (${mid.toFixed(1)} in the middle)`)
  assert.ok(sink < SINK, `${what}: a sole went ${sink.toFixed(1)} cm under the road`)
  assert.ok(round < 0.25, `${what}: the turn took ${round.toFixed(2)} s`)
  assert.ok(off < straight.off + FRAME, `${what}: both shoes were off the road for ${off.toFixed(2)} s`)
  assert.ok(air < straight.air + SINK, `${what}: both soles were ${air.toFixed(1)} cm over the road in the turn`)
  assert.ok(apart > 0, `${what}: the legs crossed by ${(-apart).toFixed(1)} cm`)
  assert.ok(squat < SQUAT, `${what}: the hips went ${squat.toFixed(1)} cm lower than the gait takes them`)
  assert.ok(march < MARCH, `${what}: a knee came ${march.toFixed(1)} cm higher than the gait takes it`)
  assert.ok(behind < straight.behind, `${what}: both feet were left ${behind.toFixed(1)} cm behind the hips`)
  assert.ok(fast < SNAP, `${what}: a foot went at ${fast.toFixed(1)} m/s`)
}
/** The gait by itself, three strides in, on the level and up and down the same road. Only a run leaves the road: a walk
 * always has a shoe on it, whatever the recording does. */
function steady(rig, strength, slope = 0) {
  const straight = [...new Set([0, slope, -slope])].map((s) => turn({ rig, slope: s, segments: [[0.5, 0], [2.4, strength]] }, 0, 1.5, 1.2))
  const worst = (key, pick) => pick(...straight.map((r) => r[key]))
  const runs = strength > 0.5
  return { off: runs ? worst('off', Math.max) : 0, air: runs ? worst('high', Math.max) : 0, fast: worst('fast', Math.max), hips: worst('hips', Math.min), knee: worst('knee', Math.min), behind: runs ? BEHIND.run : BEHIND.walk }
}
const about = (rig, strength, road, points = 6) => [1, -1].flatMap((way) => Array.from({ length: points }, (_, k) => {
  const after = 1.2 + k * 0.65 / points, yaw = way * (Math.PI - 0.05)
  return turn({ rig, ...road, segments: [[0.5, 0], [after, strength], [0.6, strength, yaw]] }, yaw, 0.5 + after, 0.3)
}))

for (const rig of RIGS) for (const [gait, strength] of [['walking', 0.32]]) {
  const straight = steady(rig, strength)
  console.log(`  (${rig}, ${gait} straight on: both soles may be off the road for ${straight.off.toFixed(2)} s, up to ${straight.air.toFixed(1)} cm, a foot at ${straight.fast.toFixed(1)} m/s)`)
  for (const [where, slope] of [['level', 0], ['uphill', 0.12], ['downhill', -0.12]]) {
    const turns = about(rig, strength, { slope }), what = `${rig}, about-face ${gait} ${where}`
    judge(what, turns, steady(rig, strength, slope))
    if (slope) continue
    const tips = median(turns.flatMap((t) => t.tips))
    console.log(`    the heel of the shoe it turns on ${tips.toFixed(0)} degrees up`)
    assert.ok(tips < TIPPED, `${what}: the shoe it turns on tips ${tips.toFixed(0)} degrees onto its toe`)
  }
}

// How soon after a turn the last shoe is let go again, and how long one takes that may go the longer way round (seconds).
const LET_GO = 0.8, LONG_WAY = 0.28
for (const rig of RIGS) for (const [gait, strength] of [['walking', 0.32]]) for (const deg of [110, 135, 161]) {
  const turns = [1, -1].flatMap((way) => Array.from({ length: 6 }, (_, k) => {
    const after = 1.2 + k * 0.65 / 6, yaw = way * deg * Math.PI / 180
    return turn({ rig, segments: [[0.5, 0], [after, strength], [0.6, strength, yaw]] }, yaw, 0.5 + after, 0.3)
  }))
  const least = Math.min(...turns.map((t) => t.apart)), mid = median(turns.map((t) => t.stray)), round = Math.max(...turns.map((t) => t.round)), fast = Math.max(...turns.map((t) => t.fast))
  const what = `${rig}, ${gait}, ${deg} degrees round`
  console.log(`  ${what}: ankles ${least.toFixed(1)} cm apart or more, a shoe strays ${mid.toFixed(1)} cm, round by ${round.toFixed(2)} s, a foot at ${fast.toFixed(1)} m/s`)
  assert.ok(least > 0, `${what}: the legs crossed by ${(-least).toFixed(1)} cm`)
  assert.ok(mid < SHOE * 0.55 && fast < SNAP && round < (deg > 160 ? LONG_WAY : 0.25), `${what}: a shoe strays ${mid.toFixed(1)} cm, a foot goes at ${fast.toFixed(1)} m/s, round in ${round.toFixed(2)} s`)
}

for (const rig of RIGS) for (const [gait, strength] of [['walk', 0.32]]) {
  const turns = [0, 0.12].flatMap((slope) => [45, 90, 135, 177].flatMap((deg) => [1, -1].map((way) => {
    const yaw = way * deg * Math.PI / 180
    return turn({ rig, slope, segments: [[0.5, 0], [0.6, strength, yaw]] }, yaw, 0.5, 0.35)
  })))
  const straight = steady(rig, strength, 0.12)
  if (gait === 'run') {
    const parted = Math.min(...turns.map((t) => t.parted))
    console.log(`    the legs ${parted.toFixed(1)} cm apart or more as they push off`)
    assert.ok(parted > PARTED, `${rig}, off into a run from a standstill: the legs were only ${parted.toFixed(1)} cm apart as they pushed off`)
  }
  // The first flight of a run is a push-off, which a run at speed says nothing about.
  judge(`${rig}, off into a ${gait} from a standstill`, turns, gait === 'run' ? { ...straight, off: Math.max(straight.off, FLIGHT - FRAME) } : straight)
}

for (const deg of [30, 45]) {
  const over = [30, 60, 120].map((fps) => replay({ scenario: 'reverse', fps, segments: [[0.5, 0], [0.4, 1, deg * Math.PI / 180]] }).trace.frames.some((f) => f.pivot))
  assert.deepEqual(over, Array(3).fill(deg > 35), `setting off ${deg} degrees round is stepped round at 30, 60 and 120 Hz: ${over}`)
}
console.log('  setting off 45 degrees round is stepped at 30, 60 and 120 Hz, 30 degrees does not')
// At 30 Hz the body is already going by the first frame, and at 120 Hz a shoe that jumps has half the time.
for (const rig of RIGS) for (const fps of [30, 120]) {
  const starts = [0, 0.12].flatMap((slope) => [45, 90, 135, 177].flatMap((deg) => [1, -1].map((way) => {
    const yaw = way * deg * Math.PI / 180
    return turn({ rig, fps, slope, segments: [[0.5, 0], [0.6, 0.32, yaw]] }, yaw, 0.5, 0.35)
  })))
  const faces = [0.32].flatMap((strength) => [1, -1].flatMap((way) => Array.from({ length: 6 }, (_, k) => {
    const yaw = way * (Math.PI - 0.05)
    return turn({ rig, fps, segments: [[0.5, 0], [1.2 + k * 0.1, strength], [0.6, strength, yaw]] }, yaw, 1.7 + k * 0.1, 0.3)
  })))
  const parted = Math.min(...starts.map((t) => t.parted)), behind = Math.max(...starts.map((t) => t.behind))
  const fast = Math.max(...faces.map((t) => t.fast)), apart = Math.min(...faces.map((t) => t.apart))
  console.log(`  ${rig} at ${fps} Hz: off into a walk the legs are ${parted.toFixed(1)} cm apart, both at most ${behind.toFixed(1)} behind; an about-face takes a foot to ${fast.toFixed(1)} m/s, ankles ${apart.toFixed(1)} cm apart`)
  assert.ok(behind < BEHIND.walk, `${rig} at ${fps} Hz, off into a walk: the legs ${parted.toFixed(1)} cm apart, both ${behind.toFixed(1)} cm behind`)
  assert.ok(fast < SNAP && apart > 0, `${rig} at ${fps} Hz, an about-face: a foot at ${fast.toFixed(1)} m/s, ankles ${apart.toFixed(1)} cm apart`)
}

judge('a painted, rutted hill', about('style-c', 0.32, { slope: 0.08, relief: 0.06 }, 4), steady('style-c', 0.32, 0.08))
for (const [what, road] of [['uphill', { slope: 0.12 }], ['downhill', { slope: -0.12 }], ['uphill, riding over the road as it does when it brakes', { slope: 0.12, skip: 0.5 }], ['on a rutted road', { slope: 0.05, relief: 0.06 }], ['on a steep and badly rutted one', { slope: 0.12, relief: 0.12 }]]) {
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
    const stands = trace.frames.flatMap((f) => f.held.map((k) => -f.shoes[k].heightCm))
    all++
    turns += stands.length > 0
    deep = Math.max(deep, ...stands)
  }
  console.log(`  ${what} a kerb: ${turns} of ${all} turns stand on a shoe, which is at most ${deep.toFixed(1)} cm in the ground`)
  assert.ok(turns > least && deep < SINK, `${what} a kerb the shoe of ${turns} turns went ${deep.toFixed(1)} cm into the ground`)
}

{
  // With a shoe at the kerb that has no room to turn there, the turn still ends.
  let all = 0
  const held = []
  for (const rig of RIGS) for (const fps of [30, 60]) for (let kerb = 692; kerb <= 708; kerb += 1) for (const deg of [90, 135, 177]) for (const way of [1, -1]) for (const strength of [0.32, 1]) {
    const { trace } = replay({ rig, scenario: 'reverse', fps, kerb, segments: [[0.5, 0], [1.2, strength, way * deg * Math.PI / 180]] })
    all++
    if (trace.frames.some((f) => f.pivot && f.time > 0.5 + LET_GO)) held.push(`${rig} at ${fps} Hz, ${way * deg} degrees, kerb ${kerb}, ${strength}`)
  }
  assert.deepEqual(held.slice(0, 3), [], `${held.length} of ${all} starts beside a kerb never let go of a shoe`)
  console.log(`  ${all} starts beside a kerb are over within ${LET_GO} s`)
}

// (It reads a steady stride. While the body brakes for the turn and sets off again, a stride made for one speed slips: that
// much is let through and no more, only there, and nothing else is. At a run it is over a shoe's length, for the moment until
// the motion set is on; what the player sees from then on is held to less in character-moves.mjs.)
for (const [gait, strength, slips] of [['walk', 0.32, 18], ['run', 1, 36]]) {
  let most = 0
  for (const fps of [30, 60, 120]) {
    const { trace } = replay({ scenario: 'reverse', fps, segments: [[0.5, 0], [1.2, strength], [1.6, strength, Math.PI], [0.9, 0]] })
    for (const f of diagnose(trace).findings) {
      const what = `Motion Lab's about-face at a ${gait}, ${fps} Hz: ${f.symptom} ${f.peak.toFixed(1)} ${f.unit} at ${f.time.toFixed(2)} s`
      assert.ok(f.time >= 1.7 && f.time < 2.7, what)
      if (f.symptom === 'gait flicker') assert.ok(f.peak <= 2, what)
      else { assert.ok((f.symptom === 'lateral slip' || f.symptom === 'moving slip') && f.peak < slips, what); most = Math.max(most, f.peak) }
    }
  }
  console.log(`  Motion Lab finds nothing before or after its about-face at a ${gait}, and in it a shoe slips ${most.toFixed(1)} cm at the most`)
}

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

{
  // A moment drawn twice is also the same from there on: the pose keeps the speed it had.
  const joints = (again) => {
    const all = []
    replay({ scenario: 'reverse', fps: 60, slope: 0.12, segments: [[0.5, 0], [0.5, 0.32, Math.PI / 2]] }, { draw({ inst, p, origin, t }) {
      if (again && Math.abs(t - 0.5) < 0.004) stepCharacterAnim(inst, p, origin, t)
      all.push(inst.currJoints.slice())
    } })
    return all
  }
  const once = joints(false), twice = joints(true)
  const moved = Math.max(...once.map((a, k) => { let most = 0; for (let i = 12; i < a.length; i += 16) most = Math.max(most, 10 * Math.hypot(a[i] - twice[k][i], a[i+1] - twice[k][i+1], a[i+2] - twice[k][i+2])); return most }))
  assert.ok(moved < 0.1, `one frame drawn twice moves a joint ${moved.toFixed(1)} cm later on`)

  // An about-face broken off by a car leaves nothing of itself behind, and nobody whose shoes are not fitted goes the longer way.
  let last
  const facing = () => last.inst.facing
  const until = (after) => replay({ scenario: 'reverse', fps: 60, segments: [[0.5, 0], [1.2, 1], [after, 1, -3.09]] }, { draw(state) { last = { ...state } } })
  until(0.034)
  const on = (p, t) => { last.t += t; stepCharacterAnim(last.inst, { ...last.p, ...p }, last.origin, last.t) }
  for (let k = 0; k < 60; k++) on({ inCar: true, footMotion: undefined, yaw: 0 }, 1 / 60)
  assert.ok(Math.abs(facing()) < 1e-6, 'sat in the car they face its way')
  on({ inCar: undefined, yaw: 3.0 }, 1 / 60)
  const way = last.inst.pivotWay
  for (const yaw of [3.0, -3.0]) {
    until(0)
    last.inst.facing = 0
    last.inst.pivotWay = 0
    on({ footMotion: undefined, yaw, walking: 1, pace: 30 }, 1 / 60)
    assert.ok(facing() * yaw > 0, `without a motor, turning to ${yaw} goes round by ${facing().toFixed(2)}`)
  }
  last.inst.pivotWay = -1
  on({ inCar: true }, 1 / 60)
  assert.equal(last.inst.pivotWay, 0, 'a car ends the turn')
  console.log(`  a frame drawn twice changes no later one; a turn broken off by a car is over (then ${way}), and somebody without a motor turns the shorter way`)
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
const hovers = lifted(0.1, 28), floats = lifted(0.5, 0)
assert.ok(hovers.stray > SHOE, `a body made to skate a centimetre up strays only ${hovers.stray.toFixed(1)} cm`)
assert.ok(floats.air > SINK && floats.off > 0.2, 'a body held up off the road passes for one that stands')
// Three frames of a walk off the road.
const hops = turn({ segments: [[0.5, 0], [0.6, 0.32, 177 * Math.PI / 180]] }, 177 * Math.PI / 180, 0.5, 0.35, { draw({ inst, t }) {
  const frame = Math.round(t * 60)
  if (frame >= 34 && frame <= 36) for (let i = 13; i < inst.currJoints.length; i += 16) inst.currJoints[i] += 0.3
} })
const walks = steady('style-c', 0.32)
assert.throws(() => judge('(lifted for three frames)', [hops], walks), /both (shoes|soles) were/, 'a walk lifted off the road for three frames passes')
// One ankle carried across the other, and hips let down by ten centimetres, with every shoe where it was.
const posed = (change) => turn({ segments: [[0.5, 0], [1.2, 0.32], [0.6, 0.32, 3]] }, 3, 1.7, 0.3, { draw({ inst, t }) {
  if (t >= 1.75 && t < 1.8) change(limbRigFor(inst.asset), inst.worldMats)
} })
assert.throws(() => judge('(legs crossed)', [posed((rig, w) => { w[rig.legR[2] * 16 + 12] -= 5 })], walks), /legs crossed/, 'crossed legs pass')
assert.throws(() => judge('(squatting)', [posed((rig, w) => { w[rig.legL[0] * 16 + 13] -= 1; w[rig.legR[0] * 16 + 13] -= 1 })], walks), /hips went/, 'a squat passes')
console.log('character-turns: ok')

// ── A sprint turned back on itself stops on the lean and the foot its take has (#2962) ──
// The take's first step brakes: trunk thrown back, shoe well out in front. A blend that outlasts that step shows neither. Twelve moments of
// the stride, by the page's own keys: each first step beside the same moment of the take alone. And what makes it quick must not make it jump:
// over the three frames from the cut no bone of the legs or trunk turns, nor do the hips go, much further in a frame than the takes do by themselves.
{
  const LEAN = 5, REACH = 4, TURN = 32, HIPS = 8 // degrees, cm, degrees a frame, cm a frame
  const set = parseMotionSet(file('sf/characters/player.mot')), asset = wearMotion(player, set, sampleClipPose), rig = limbRigFor(asset), nodes = asset.nodes.length
  const t = new Float32Array(3 * nodes), r = new Float32Array(4 * nodes), s = new Float32Array(3 * nodes)
  const bones = [rig.hips, ...rig.spine, ...rig.legL, ...rig.legR]
  /** How far the trunk leans and each toe is ahead of the hips along -z, the way of the run. */
  const stance = (wm, yaw) => {
    const ahead = (n) => Math.sin(yaw) * wm[n * 16 + 12] - Math.cos(yaw) * wm[n * 16 + 14], up = (n) => wm[n * 16 + 13]
    return { lean: Math.atan2(ahead(rig.neck) - ahead(rig.hips), up(rig.neck) - up(rig.hips)) * 180 / Math.PI, toes: [rig.toeL, rig.toeR].map((n) => 10 * (ahead(n) - ahead(rig.hips))) }
  }
  /** How far bone `n` turns from one frame to the next. */
  const turned = (a, b, n) => {
    const way = (m, c) => { const v = [0, 1, 2].map((k) => m[n * 16 + c * 4 + k]), l = Math.hypot(...v); return v.map((x) => x / l) }
    let trace = 0
    for (let c = 0; c < 3; c++) { const p = way(a, c), q = way(b, c); trace += p[0] * q[0] + p[1] * q[1] + p[2] * q[2] }
    return Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * 180 / Math.PI
  }
  const steps = [], most = { turn: 0, hips: 0 }
  for (let moment = 0; moment < 12; moment++) {
    const go = 70 + 4 * moment, c = course({ asset, slope: 0 })
    let cut = -1, last, marks = 0, landed = false
    for (let i = 0; i < go + 40; i++) {
      const { inst } = c.step(i < 20 ? [] : ['ShiftLeft', i < go ? 'KeyW' : 'KeyS']), now = inst.matcher?.now
      if (i >= go && cut < 0 && inst.matched && /180/.test(set.takes[now.take].name)) cut = i
      if (cut >= 0 && i < cut + 3) {
        for (const n of bones) most.turn = Math.max(most.turn, turned(last, inst.worldMats, n))
        most.hips = Math.max(most.hips, 10 * Math.hypot(...[12, 13, 14].map((k) => inst.worldMats[rig.hips * 16 + k] - last[rig.hips * 16 + k])))
      }
      const side = cut >= 0 && i > cut && !landed ? [3, 12].findIndex((shoe) => now.contacts & shoe && !(marks & shoe)) : -1
      if (side >= 0) {
        landed = true
        const take = set.takes[now.take], alone = new Float32Array(16 * nodes)
        sampleClipPose(asset, asset.clips[asset.motion.first + now.take], now.time, t, r, s)
        forwardKinematics(asset, t, r, s, alone)
        const shown = stance(inst.worldMats, Math.atan2(-inst.model[8], inst.model[0])), own = stance(alone, -set.root[3 * (take.first + Math.round(now.time * set.fps)) + 2])
        steps.push({ lean: shown.lean - own.lean, reach: own.toes[side] - shown.toes[side] })
      }
      marks = now?.contacts ?? 0
      last = inst.worldMats.slice()
    }
  }
  assert.equal(steps.length, 12, 'every reversal puts a shoe down')
  const lean = median(steps.map((x) => x.lean)), reach = median(steps.map((x) => x.reach))
  console.log(`turned back at a run: first step ${lean.toFixed(1)}° short of its take's lean back and ${reach.toFixed(1)} cm short of its reach; most in a frame ${most.turn.toFixed(0)}°, hips ${most.hips.toFixed(1)} cm`)
  assert.ok(lean < LEAN, `turned back at a run the trunk is ${lean.toFixed(1)}° short of its take's lean at the first step (${LEAN} allowed)`)
  assert.ok(reach < REACH, `turned back at a run the first shoe down is ${reach.toFixed(1)} cm short of where its take puts it (${REACH} allowed)`)
  assert.ok(most.turn < TURN && most.hips < HIPS, `turned back at a run the body jumps: ${most.turn.toFixed(0)}° (${TURN}) and hips ${most.hips.toFixed(1)} cm (${HIPS}) in a frame`)
}

// ── A jog turned back does not drop at the hips (#2962) ──
// A jog turn can put its shoe down a frame or two after it comes in, with the hips far lower than the jog had them. Given the sprint's quick blend they
// fell 6 to 7 cm in a frame at some moments of the stride; over the blend every other turn has, 3.6 cm at the most. Hips over the figure's own root,
// for the third of a second from the key, at every second frame of the stride: a few moments in a row are the bad ones.
{
  const DROP = 5 // cm a frame
  const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), hips = limbRigFor(asset).hips * 16 + 13
  let most = 0, where = '', turned = 0
  for (const back of [['KeyS'], ['KeyS', 'KeyD'], ['KeyS', 'KeyA']]) for (let moment = 0; moment < 48; moment += 2) {
    const go = 70 + moment, c = course({ asset, slope: 0 })
    let last = NaN, seen = false
    for (let i = 0; i < go + 20; i++) {
      const { inst } = c.step(i < 20 ? [] : i < go ? ['KeyW'] : back), up = 10 * inst.model[5] * inst.worldMats[hips], take = asset.motion.index.set.takes[inst.matcher?.now.take ?? 0].name
      if (i >= go) {
        seen ||= inst.matched && /^turn-jog-1(80|35)/.test(take)
        if (Math.abs(up - last) > most) { most = Math.abs(up - last); where = `${back.join('+')}, moment ${moment}, ${Math.round((i - go + 1) * 1000 / 60)} ms, ${take}` }
      }
      last = up
    }
    if (seen) turned++
  }
  console.log(`turned back at a jog, ${turned} of 72 by a recorded jog turn: hips move ${most.toFixed(1)} cm in a frame at the most (${where})`)
  assert.ok(turned >= 60, `only ${turned} of 72 jogs turned back by a recorded jog turn`)
  assert.ok(most < DROP, `turned back at a jog the hips move ${most.toFixed(1)} cm in a frame (${DROP} allowed): ${where}`)
}

// ── A shoe that stands stays put while one take goes over to another (#2962) ──
// A sprint turned back ends in a jog's turn, often with a shoe just down. The jog's take turns the body otherwise, and what a shoe was held by was
// added to a blend that had it already: in the one frame of the change the toe went 12 to 27 cm over the road, and stood again. Every second moment
// of the stride, straight back and across the picture: toes that the jog's take has standing, and that were as good as down the frame before.
{
  const MOVES = 2, DOWN = 180 // cm in the frame of the change, cm a second before it
  const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), rig = limbRigFor(asset), { set } = asset.motion.index
  let most = 0, where = '', seen = 0
  for (const [there, back] of [['KeyW', 'KeyS'], ['KeyA', 'KeyD']]) for (let moment = 0; moment < 48; moment += 2) {
    const go = 70 + moment, c = course({ asset, slope: 0 }), toes = []
    let was = null
    for (let i = 0; i < go + 50; i++) {
      const { inst, anchor } = c.step(i < 20 ? [] : ['ShiftLeft', i < go ? there : back]), m = inst.model, now = inst.matcher?.now
      toes.push([rig.toeL, rig.toeR].map((n) => [0, 2].map((a) => 10 * (anchor[a] + m[12 + a] + [0, 1, 2].reduce((v, k) => v + m[4 * k + a] * inst.worldMats[n * 16 + 12 + k], 0)))))
      const take = inst.matched ? set.takes[now.take].name : ''
      if (i >= go && /^turn-sprint/.test(was) && /^turn-jog/.test(take)) for (const [k, shoe] of [3, 12].entries()) {
        const went = (j) => Math.hypot(toes[j][k][0] - toes[j - 1][k][0], toes[j][k][1] - toes[j - 1][k][1])
        if (!(now.contacts & shoe) || went(i - 1) * 60 > DOWN) continue
        seen++
        if (went(i) > most) { most = went(i); where = `${there} to ${back}, moment ${moment}, ${Math.round((i - go + 1) * 1000 / 60)} ms, ${k ? 'right' : 'left'} toe, ${was} to ${take}` }
      }
      was = take
    }
  }
  console.log(`sprint turns going over to a jog's with a shoe down, ${seen}: the toe moves ${most.toFixed(1)} cm in that frame at the most${where && ` (${where})`}`)
  assert.ok(seen >= 15, `only ${seen} sprint turns went over to a jog's with a shoe down`)
  assert.ok(most < MOVES, `a shoe that stands moves ${most.toFixed(1)} cm in the frame of a change of take (${MOVES} allowed): ${where}`)
}

// ── A shoe the next take has in the air is let go without a snap of the knee (#2962) ──
// Held for the one frame of the change, a shoe already on its way up drew the leg out straight and let it back: 54, 24 and 58 degrees in three
// frames. At a jog the take can change twice in a row, with a shoe about to be picked up as the leg can give no more: held once more instead, in its
// last frame on the ground, the knee went 49, 22 and 58. Read how much further a knee is straightened than in the frames on both sides, in that
// last frame, where a push-off does some of it by itself, and in the three once the shoe is up (or the new take has it up). LAST and UP are the
// worst of turns straight back before shoes were held through a change. (UP is a sprint's: a jog's was 34, from what a shoe was held by added twice.)
{
  const LAST = { sprint: { 30: 25, 60: 19.6 }, jog: { 30: 23.4, 60: 14.7 } }, UP = { 30: 17.8, 60: 7.1 }, OVER = 2 // degrees
  const set = parseMotionSet(file('sf/characters/player.mot'))
  for (const body of [player, roster.find((a) => a.name === 'style-c')]) for (const gait of ['sprint', 'jog']) for (const fps of [30, 60]) {
    const asset = wearMotion(body, set, sampleClipPose), rig = limbRigFor(asset), q = fps / 60
    const most = [0, 0], where = ['', '']
    let seen = 0
    for (const [there, back] of [['KeyW', 'KeyS'], ['KeyA', 'KeyD']]) for (let moment = 0; moment < 48; moment += 2) {
      const go = (70 + moment) * q, c = course({ asset, slope: 0, fps }), drawn = []
      for (let i = 0; i < go + 66 * q; i++) {
        const { inst } = c.step(i < 20 * q ? [] : [...(gait === 'sprint' ? ['ShiftLeft'] : []), i < go ? there : back]), w = inst.worldMats, now = inst.matcher?.now
        drawn.push({ cuts: now?.cuts, contacts: now?.contacts ?? 0, take: now && set.takes[now.take].name, knees: [rig.legL, rig.legR].map((leg) => {
          const [h, k, a] = leg.map((n) => w.slice(n * 16 + 12, n * 16 + 15)), long = (x, y) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])
          const upper = long(h, k), lower = long(k, a)
          return Math.acos(Math.max(-1, Math.min(1, (long(h, a) ** 2 - upper ** 2 - lower ** 2) / (2 * upper * lower)))) * 180 / Math.PI
        }) })
      }
      for (const [k, shoe] of [3, 12].entries()) for (let i = Math.ceil(go), since = 3; i < drawn.length - 1; i++) {
        const [was, is, then] = [drawn[i - 1], drawn[i], drawn[i + 1]]
        since = is.contacts & shoe ? 3 : was.contacts & shoe || is.cuts !== was.cuts ? 0 : since + 1
        const up = is.contacts & shoe ? 0 : 1
        if (up ? since > 2 : then.contacts & shoe) continue
        seen++
        const snaps = Math.min(was.knees[k], then.knees[k]) - is.knees[k]
        if (snaps > most[up]) { most[up] = snaps; where[up] = `${there} to ${back}, moment ${moment}, frame ${i - Math.ceil(go)}, ${k ? 'right' : 'left'} knee ${[was, is, then].map((f) => f.knees[k].toFixed(0)).join(', ')}, ${was.take} to ${is.take}` }
      }
    }
    console.log(`${asset.name}, ${gait} turns at ${fps} Hz, ${seen} frames of shoes let go: a knee straightens and bends again by ${most[0].toFixed(1)} degrees at the most in the last frame on the ground (${where[0]}) and ${most[1].toFixed(1)} once up (${where[1]})`)
    assert.ok(seen > 200, `only ${seen} frames of shoes let go`)
    for (const [up, allowed] of [LAST[gait][fps] + OVER, UP[fps] + OVER].entries()) assert.ok(most[up] < allowed, `${asset.name}, ${gait} turns at ${fps} Hz: a knee snaps straight and back by ${most[up].toFixed(1)} degrees ${up ? 'once its shoe is up' : 'in the last frame of its shoe on the ground'} (${allowed} allowed): ${where[up]}`)
  }
}

// ── A runner who brakes does it on a shoe (#2962) ──
// The sprint turn that brakes on one shoe and goes round on it has that shoe and then the other down in its recording, turning and skidding by 9 and
// 25 cm at the ball of the foot, so neither was marked and nothing held them: from 4 m/s to a stand he slid on two moving shoes. They are planted now. Read from 200 to 700 ms after the keys turn, which is the braking
// and the push off: how long no toe stands, of a turn begun by that take on either side, on average and at the worst.
// The same for `turn-sprint-180-e`, whose two shoes were missed as well, and which was left half way for a place in another take where no shoe comes down for six frames.
// So where a sprint turn right round goes over to another, a shoe of the new one is down within a tenth of a second of its own time, or as soon as in the one it left.
{
  const STANDS = 50, ALLOWED = { b: { 30: [250, 350], 60: [250, 350] }, e: { 30: [290, 400], 60: [260, 350] } } // cm a second; ms on average and at the most
  const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), rig = limbRigFor(asset), { set } = asset.motion.index
  // How many frames of `take` go by from `time` in it until a shoe of it is down.
  const waitsAt = (take, time) => {
    const at = take.first + Math.min(take.count - 1, Math.round(time * set.fps))
    let n = 0
    while (at + n < take.first + take.count && !set.contacts[at + n]) n++
    return n
  }
  // The wait in the take gone to, and in the one left at `left` had it played on through this frame: at the rate it is played at, which is not always 1.
  const change = (from, left, { take, time, rate }, fps) => ({ n: waitsAt(set.takes[take], time), stays: waitsAt(from, left + rate / fps) })
  const over = ({ n, stays }) => n - Math.max(3, stays)
  // A change that has to be refused, by one frame: read at a rate of 1, the turn it leaves seemed to have its shoe no sooner down than the one it goes to.
  {
    const fps = 30, go = (70 + 14) / 2, c = course({ asset, slope: 0, fps }), to = set.takes.findIndex(({ name }) => name === 'turn-sprint-180-c-left')
    let from = null, left = 0, forced = null
    for (let i = 0; i < go + 21 && !forced; i++) {
      const { now } = c.step(i < 10 ? [] : ['ShiftLeft', i < go ? 'KeyW' : 'KeyS']).inst.matcher
      if (i >= go && from?.name === 'turn-sprint-180-d-left' && Math.round((left + now.rate / fps) * set.fps) === 17) forced = { ...change(from, left, { take: to, time: 21 / set.fps, rate: now.rate }, fps), rate: now.rate }
      from = set.takes[now.take]; left = now.time
    }
    assert.ok(forced, 'KeyW to KeyS, moment 14 at 30 Hz: no longer comes to frame 17 of turn-sprint-180-d-left')
    console.log(`a change forced from turn-sprint-180-d-left at 17 to turn-sprint-180-c-left at 21, played at ${forced.rate.toFixed(2)}: a shoe is down ${forced.n} frames later, ${forced.stays} had it stayed`)
    assert.deepEqual([forced.n, forced.stays], [5, 4], 'the forced change is not read as it is')
    assert.ok(over(forced) > 0, 'a change to a longer wait for a shoe is let through')
  }
  for (const fps of [30, 60]) {
    const q = fps / 60, slid = { b: [], e: [] }, waits = []
    for (const [there, back] of [['KeyW', 'KeyS'], ['KeyA', 'KeyD'], ['KeyD', 'KeyA']]) for (let moment = 0; moment < 48; moment += 2) {
      const go = (70 + moment) * q, c = course({ asset, slope: 0, fps })
      let was, turn = '', ms = 0, cuts = 0, from = null, left = 0
      for (let i = 0; i < go + 42 * q; i++) {
        const { inst, anchor } = c.step(i < 20 * q ? [] : ['ShiftLeft', i < go ? there : back]), m = inst.model, after = (i - go + 1) * 1000 / fps
        const toes = [rig.toeL, rig.toeR].map((n) => [0, 2].map((a) => 10 * (anchor[a] + m[12 + a] + [0, 1, 2].reduce((v, k) => v + m[4 * k + a] * inst.worldMats[n * 16 + 12 + k], 0))))
        if (i >= go && inst.matched) turn ||= set.takes[inst.matcher.now.take].name.match(/^turn-sprint-.*/)?.[0] ?? ''
        const now = inst.matched ? inst.matcher.now : null, take = now && set.takes[now.take]
        if (i >= go && now && now.cuts !== cuts && from?.name.startsWith('turn-sprint-180') && /^turn-.*-180-/.test(take.name)) {
          waits.push({ ...change(from, left, now, fps), where: `${there} to ${back}, moment ${moment}, ${from.name} to ${take.name} at ${now.time.toFixed(2)} s` })
        }
        if (now) { cuts = now.cuts; from = take; left = now.time }
        if (after > 200 && after < 701 && toes.every((toe, k) => Math.hypot(toe[0] - was[k][0], toe[1] - was[k][1]) * fps > STANDS)) ms += 1000 / fps
        was = toes
      }
      slid[turn.match(/^turn-sprint-180-([be])-/)?.[1]]?.push({ ms, where: `${there} to ${back}, moment ${moment}, ${turn}` })
    }
    const late = waits.reduce((a, b) => over(b) > over(a) ? b : a)
    const waited = `${waits.length} changes from a sprint turned right round to another turn at ${fps} Hz: at the worst a shoe of the new take is down ${late.n} of its frames later, ${late.stays} had it stayed (3 allowed, or as many; ${late.where})`
    console.log(waited)
    assert.ok(waits.length >= 20, `only ${waits.length} changes from a sprint turned right round at ${fps} Hz`)
    assert.ok(over(late) <= 0, waited)
    for (const [take, turns] of Object.entries(slid)) {
      const mean = turns.reduce((a, b) => a + b.ms, 0) / turns.length, worst = turns.reduce((a, b) => b.ms > a.ms ? b : a), [most, longest] = ALLOWED[take][fps]
      const says = `sprints turned round by turn-sprint-180-${take} at ${fps} Hz: of the half second of braking and pushing off no toe stands for ${mean.toFixed(0)} ms on average (${most} allowed), ${worst.ms.toFixed(0)} at the most (${longest} allowed; ${worst.where})`
      console.log(`${turns.length} ${says}`)
      assert.ok(turns.length >= 10, `only ${turns.length} sprints turned round by turn-sprint-180-${take} at ${fps} Hz`)
      assert.ok(mean < most && worst.ms < longest, says)
    }
  }
}

// ── A short sprint turned back comes round as soon as it did (#2962) ──
// Kept out of the middle of a turn right round altogether, a body three eighths of a second into its sprint ran on through a turn of 135 degrees and was
// within 15 degrees of its new way 160 ms later than before. And one that left its turn for a jog turn instead had a knee snap by 14 cm in a frame.
{
  const fps = 120, asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), rig = limbRigFor(asset)
  const wrap = (a) => a - Math.round(a / (2 * Math.PI)) * 2 * Math.PI
  const press = (there, back, run) => {
    const c = course({ asset, slope: 0, fps }), go = 40 + run
    let ms = Infinity, side = 0, was, knee = 0, at = 0
    for (let i = 0; i < go + 120; i++) {
      const { inst, anchor, p } = c.step(i < 40 ? [] : ['ShiftLeft', i < go ? there : back]), m = inst.model, off = wrap(inst.facing - p.yaw), after = (i - go + 1) * 1000 / fps
      // (From the body's own place, in cm.)
      const knees = [rig.legL[1], rig.legR[1]].map((n) => [0, 1, 2].map((a) => 10 * (anchor[a] - p.at[a] + m[12 + a] + [0, 1, 2].reduce((v, k) => v + m[4 * k + a] * inst.worldMats[n * 16 + 12 + k], 0))))
      if (i === go + 24) side = Math.sign(off)
      if (i >= go && ms === Infinity && Math.abs(off) < 15 * Math.PI / 180) ms = after
      if (i >= go) for (const k of [0, 1]) { const d = Math.hypot(...knees[k].map((v, a) => v - was[k][a])); if (d > knee) { knee = d; at = i - go } }
      was = knees
    }
    return { ms, side, knee, at }
  }
  // The longest each took before the change, and 50 ms (three frames of sixty).
  const sides = new Set()
  for (const [there, back, most] of [['KeyW', 'KeyS', 640], ['KeyS', 'KeyW', 480], ['KeyD', 'KeyA', 575]]) for (const run of [45, 46, 47]) {
    const { ms, side } = press(there, back, run), says = `${there} for ${run} frames at 120 Hz and then ${back}: within 15 degrees of the new way after ${ms.toFixed(0)} ms (${most} allowed)`
    console.log(says)
    sides.add(side)
    assert.ok(ms < most, says)
  }
  assert.equal(sides.size, 2, 'the short sprints turned back all went round by one side')
  const { knee, at } = press('KeyA', 'KeyD', 176), says = `a sprint of 176 frames turned back at 120 Hz: a knee moves ${knee.toFixed(1)} cm in a frame at the most, at frame ${at} (11 allowed)`
  console.log(says)
  assert.ok(knee < 11, says)
}

// ── A frame drawn twice at one moment leaves the turn as it was (#2962) ──
// The second drawing took the toes to stand still, so a swinging one was held at the next change of take, 17 cm from where it goes.
{
  const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), rig = limbRigFor(asset)
  let apart = 0, lost = 0, where = ''
  for (const [there, back] of [['KeyW', 'KeyS'], ['KeyA', 'KeyD']]) for (let moment = 0; moment < 48; moment += 6) {
    const once = course({ asset, slope: 0 }), twice = course({ asset, slope: 0 }), go = 70 + moment
    for (let i = 0; i < go + 50; i++) {
      const keys = i < 20 ? [] : ['ShiftLeft', i < go ? there : back], a = once.step(keys).inst, { inst: b, p, anchor, t } = twice.step(keys), goes = b.toesGo.slice()
      stepCharacterAnim(b, p, anchor, t)
      for (let k = 0; k < 6; k++) lost = Math.max(lost, Math.abs(goes[k] - b.toesGo[k]))
      for (const n of [rig.toeL, rig.toeR]) {
        const off = 10 * Math.hypot(...[12, 13, 14].map((k) => a.worldMats[n * 16 + k] - b.worldMats[n * 16 + k]))
        if (off > apart) { apart = off; where = `${there} to ${back}, moment ${moment}, frame ${i - go}` }
      }
    }
  }
  console.log(`every frame of a sprint turn drawn twice: a toe is ${apart.toFixed(3)} cm from where it is drawn once at the most, and loses ${lost.toFixed(1)} cells a second`)
  assert.ok(apart < 0.1, `drawn twice, a toe is ${apart.toFixed(1)} cm off: ${where}`)
  assert.ok(lost < 1e-6, `drawn twice, a toe's speed changes by ${lost.toFixed(1)} cells a second`)
}
