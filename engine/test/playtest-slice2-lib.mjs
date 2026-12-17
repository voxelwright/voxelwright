// The Gameplay Slice 2 telemetry analyzer (#1924): a night drive at speed, then on foot into a walk-in storefront and
// out again. It runs Action Slice 1's checks (playtest-action-slice-lib.mjs) over the motion probe's rows and adds the
// checks for the drive's speed and streaming and for the doorway. Pure: no browser, no GPU. Unit tests:
// playtest-slice2-unit.mjs.
//
// The probe's `indoors` column is the separate room's (interiors.active): a walk-in shop (engine/page/walkin-interiors.ts)
// never sets it. So the runner samples `engine.walkIn` itself, once a frame, into `track`:
//   { now, inside, place, ready, separate, depth, x, y, z, floorY, riding, hour, late, wanted, stale }
// (`now`: the rAF time the rows carry; feet `x, y, z` and `floorY` in metres; `late`: world.stats.lateSectorInFrustum).
//
// A check is `pass`, `fail` or `not-measured`. Missing data is never a pass.
import { MOTION_CUT, MOTION_KEYS, MOTION_SCHEMA } from '../page/pace-probe.ts'
import { analyze, markdown, readRows } from './playtest-action-slice-lib.mjs'

export const BOUNDS = {
  /** A night drive reaches this (km/h) and holds it this long (s): one frame thrown past it by a crash is no drive. */
  nightKmh: 90, nightHeldS: 3,
  /** Night, on the game's clock. */
  nightFrom: 20, nightTo: 5,
  /** Fewest driving frames a streaming verdict is believed from. */
  driveFrames: 200,
  /** Two changes of inside/outside closer than this (ms) are a flip-flop. */
  flipMs: 500,
  /** The player stays inside this long (s) for it to have been a visit. */
  insideS: 1.5,
  /** Frames judged within `flipMs` of a door change, and in all of a shop visit (the eye check's own floor). */
  doorFrames: 10,
  /** A row's sample is its frame's own: both carry that rAF time. None further off than this (ms) stands for it. */
  joinMs: 50,
  /** The share of a judged span's rows that need a sample of their own, and of the rows indoors that the eye check
   *  must be able to judge (keys, covers and pauses excuse some). */
  sampled: 0.95, judgedIndoors: 0.75,
  /** The drive ended stopped, this near the shop along the route (m): the runner sprints the rest (the braking point
   *  assumes 5 m/s², so a car that brakes harder stops short). */
  arriveM: 150,
  /** A drop (m) of the feet or the eye within `dropMs`, or a feet step this far in one frame, is a fall or a teleport. */
  dropM: 0.8, dropMs: 500, stepM: 0.8,
  /** A jump takes the feet at least this high (m). */
  jumpM: 0.3,
  /** Sprinting: Shift held on foot, moving at least this fast (m/s), for this long in all (s). A walk is slower. */
  sprintMs: 3, sprintS: 0.5,
  /** A shop visit is judged from this long (ms) before the entry to this long after the exit. The first second of a
   *  window is the eye check's warm-up. */
  leadMs: 2000, tailMs: 1000,
}

const SHIFT = 1 << MOTION_KEYS.indexOf('ShiftLeft')
const SPACE = 1 << MOTION_KEYS.indexOf('Space')
/** A key change on foot excuses the eye this long (playtest-action-slice-lib.mjs's KEY_MS): such frames judge nothing. */
const KEY_MS = 250
/** The eye's own jerk bound (the shared check's), for a landing's sideways part. */
const JERK_M = 0.08
/** Anomalies that say the world was not there when it was needed. */
const UNREADY = ['late_sector_in_frustum', 'tile_load_failure', 'pool_exhausted', 'invisible_hit']

const finite = (...v) => v.every((x) => typeof x === 'number' && Number.isFinite(x))
const round = (x, n = 2) => (Number.isFinite(x) ? Number(x.toFixed(n)) : null)
const check = (id, title, status, detail = {}) => ({ id, title, status, ...detail })
const verdictOf = (bad) => (bad ? 'fail' : 'pass')
const isNight = (hour) => finite(hour) && (hour >= BOUNDS.nightFrom || hour <= BOUNDS.nightTo)

/** Each row's sample of the track: the nearest in time, within `joinMs`, and no other row's. */
export function join(rows, track) {
  let j = 0, used = -1
  return rows.map((r) => {
    while (j + 1 < track.length && Math.abs(track[j + 1].now - r.now) <= Math.abs(track[j].now - r.now)) j++
    if (!track.length || j === used || Math.abs(track[j].now - r.now) > BOUNDS.joinMs) return null
    used = j
    return track[j]
  })
}

/** The share of the rows that `judged` picks which have a sample. */
function sampledShare(rows, samples, judged) {
  let all = 0, had = 0
  for (let i = 0; i < rows.length; i++) {
    if (!judged(rows[i])) continue
    all++
    if (samples[i]) had++
  }
  return all ? had / all : 0
}
const inside = (span) => (r) => r.now >= span.from && r.now <= span.to
const tooFew = (share) => `the walk-in samples cover ${Math.floor(share * 100)}% of the frames, need ${BOUNDS.sampled * 100}%`

/** Whether the eye check can judge each row: three good frames, none covered or paused, and no key or mark that
 *  excuses it (playtest-action-slice-lib.mjs's eyeCheck). */
function judgeable(rows, marks) {
  let keysAt = -Infinity
  return rows.map((b, i) => {
    if (i && b.keys !== rows[i - 1].keys) keysAt = b.now
    if (i < 2) return false
    const a = rows[i - 1], p = rows[i - 2]
    const dt = b.now - a.now, was = a.now - p.now
    return dt > 0 && was > 0 && dt <= 100 && was <= 100 && !b.paused && !a.covered && !b.covered && b.now - keysAt > KEY_MS &&
      !marks.some((m) => b.now >= m.from && b.now <= m.to) && finite(p.eyeX, a.eyeX, b.eyeX, p.eyeY, a.eyeY, b.eyeY, p.eyeZ, a.eyeZ, b.eyeZ)
  })
}

/** The dump with `indoors` also set where the track says the player was in a walk-in shop. The input is left as it was. */
function withWalkins(dump, track) {
  const col = dump.columns.indexOf('indoors'), at = dump.columns.indexOf('now')
  const samples = join(dump.rows.map((row) => ({ now: row[at] })), track)
  return { ...dump, rows: dump.rows.map((row, i) => (samples[i]?.inside ? row.with(col, 1) : row)) }
}

/** A landing stops the eye's fall in a frame or two: physics, not a camera fault. After each jump on foot, those frames
 *  are excused one at a time, each only while the eye is slowing to a stop and nothing but its height changes course. */
export function landingMarks(rows) {
  const marks = []
  let pressed = -Infinity, open = false
  const speed = (from, to, k) => (to[k] - from[k]) / ((to.now - from.now) / 1000)
  const good = (p, a, b) => b.now > a.now && a.now > p.now && finite(p.eyeX, a.eyeX, b.eyeX, p.eyeY, a.eyeY, b.eyeY, p.eyeZ, a.eyeZ, b.eyeZ)
  const sideways = (p, a, b) => Math.hypot(speed(a, b, 'eyeX') - speed(p, a, 'eyeX'), speed(a, b, 'eyeZ') - speed(p, a, 'eyeZ')) * ((b.now - a.now) / 1000)
  for (let i = 2; i < rows.length; i++) {
    const p = rows[i - 2], a = rows[i - 1], b = rows[i]
    if (b.carId || a.carId || p.carId) { open = false; continue }
    if (b.keys & SPACE && !(a.keys & SPACE)) { pressed = b.now; open = true }
    if (!open || b.now - pressed > 1500 || !good(p, a, b)) continue
    const fell = speed(p, a, 'eyeY')
    if (!(fell < -1 && speed(a, b, 'eyeY') > fell + 0.8)) continue
    for (let j = i; j < rows.length && rows[j].now - b.now <= 60; j++) {
      const c = rows[j], before = rows[j - 1], first = rows[j - 2]
      if (!good(first, before, c) || sideways(first, before, c) > JERK_M) break
      // (A landing only slows the fall: the eye goes no further down than the frame before would take it, and not back up.)
      const rise = c.eyeY - before.eyeY, reach = Math.max(0, -speed(first, before, 'eyeY')) * ((c.now - before.now) / 1000) + 0.02
      if (rise > 0.01 || rise < -reach) break
      marks.push({ name: 'landing', from: c.now - 0.5, to: c.now + 0.5 })
    }
    open = false
  }
  return marks
}

/** Every change between outside and inside. */
function transitions(track) {
  const out = []
  for (let i = 1; i < track.length; i++) {
    if (Boolean(track[i].inside) !== Boolean(track[i - 1].inside)) out.push({ at: track[i].now, to: track[i].inside ? 1 : 0 })
  }
  return out
}

/** The first visit that lasted, and was left: `{ entry, exit }` of changes, or null. */
function visit(changes) {
  for (let i = 0; i + 1 < changes.length; i++) {
    if (changes[i].to === 1 && changes[i + 1].to === 0 && changes[i + 1].at - changes[i].at >= BOUNDS.insideS * 1000) return { entry: changes[i], exit: changes[i + 1] }
  }
  return null
}

/** The span a shop visit is judged over: round every change there was. */
function shopSpan(changes) {
  if (!changes.length) return null
  return { from: changes[0].at - BOUNDS.leadMs, to: changes.at(-1).at + BOUNDS.tailMs }
}

/** How long (s) a night drive held `nightKmh`, and its top. */
function nightDrive(rows, samples) {
  let held = 0, best = 0, top = 0, frames = 0, hour = null
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i], s = samples[i]
    if (!(r.carId > 0) || !isNight(s?.hour) || !finite(r.kmh)) { held = 0; continue }
    frames++
    hour = s.hour
    const kmh = Math.abs(r.kmh)
    top = Math.max(top, kmh)
    held = kmh >= BOUNDS.nightKmh && rows[i - 1].carId === r.carId ? held + Math.min(0.1, (r.now - rows[i - 1].now) / 1000) : 0
    best = Math.max(best, held)
  }
  return { frames, hour, topKmh: round(top, 1), heldS: round(best) }
}

function jumped(rows, samples) {
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i], s = samples[i]
    // (Only the scripted jump counts: not a hop to get unstuck.)
    if (r.phase !== 'sprint-jump' || r.carId > 0 || !(r.keys & SPACE) || rows[i - 1].keys & SPACE || !finite(s?.y)) continue
    for (let j = i + 1; j < rows.length && rows[j].phase === 'sprint-jump' && rows[j].now - r.now <= 1000; j++) if (samples[j]?.y - s.y >= BOUNDS.jumpM) return true
  }
  return false
}

function sprinted(rows, samples) {
  let seconds = 0
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i], s = samples[i], was = samples[i - 1]
    if (r.phase !== 'sprint-jump' || r.carId > 0 || !(r.keys & SHIFT) || !s || !was || s === was || !finite(s.x, s.z, was.x, was.z)) continue
    const dt = (s.now - was.now) / 1000
    const speed = Math.hypot(s.x - was.x, s.z - was.z) / dt
    if (dt > 0 && dt <= 0.1 && speed >= BOUNDS.sprintMs && speed < 15) seconds += dt
  }
  return seconds >= BOUNDS.sprintS
}

function playedCheck(rows, samples, track, changes, did) {
  const title = 'Gameplay Slice 2 was played through'
  const problems = []
  if (did?.mount !== 'F') problems.push('F did not get into the car')
  const drive = nightDrive(rows, samples)
  if (!(drive.topKmh >= BOUNDS.nightKmh)) problems.push(`night driving never reached ${BOUNDS.nightKmh} km/h`)
  if (did?.dismount !== 'F') problems.push('F did not get out')
  const left = did?.drive?.shopLeftM
  if (!(did?.drive?.ended === 'stopped' && finite(left) && Math.abs(left) <= BOUNDS.arriveM)) problems.push(`the drive did not end at the shop (${did?.drive?.ended ?? 'no drive'}, ${finite(left) ? `${left} m left` : 'no distance'})`)
  if (did?.approach?.how !== 'walked') problems.push('the player did not walk to the door')
  if (!(did?.visit?.entered && did.visit.exited)) problems.push('the runner did not finish its walk in and out')
  if (!track.length) problems.push('the walk-in shop was not sampled')
  if (track.some((s) => s.inside && !(did?.shopId && s.place === did.shopId))) problems.push('the room walked into was not the shop\'s')
  if (!sprinted(rows, samples)) problems.push('no sprint on foot')
  if (!jumped(rows, samples)) problems.push('no jump on foot')
  const share = sampledShare(rows, samples, (r) => r.phase === 'sprint-jump')
  if (share < BOUNDS.sampled) problems.push(`in the sprint and jump, ${tooFew(share)}`)
  if (!changes.some((c) => c.to === 1)) problems.push('never walked into a shop')
  else if (!visit(changes)) problems.push(`never stayed inside ${BOUNDS.insideS} s and walked out again`)
  else if (changes.length !== 2) problems.push(`went in or out ${changes.length} times, not once each way`)
  if (problems.length) return check('slice-played', title, 'not-measured', { why: problems.join('; '), problems })
  return check('slice-played', title, 'pass', { did })
}

function speedCheck(rows, samples) {
  const title = 'At night the car holds speed'
  const drive = nightDrive(rows, samples)
  if (!drive.frames) return check('night-speed', title, 'not-measured', { why: 'no frame at the wheel at night', ...drive })
  if (!(drive.heldS >= BOUNDS.nightHeldS)) return check('night-speed', title, 'not-measured', { why: `${BOUNDS.nightKmh} km/h held ${drive.heldS} s, need ${BOUNDS.nightHeldS}`, ...drive })
  return check('night-speed', title, 'pass', drive)
}

/** What `late` grew by over the recording. The world zeroes it now and then (a reset, a drive's start): what it holds
 *  after a fall is new. Null where a sample lacks it and none was seen to grow. */
function lateSectors(track) {
  let grew = 0, holes = !track.length
  for (let i = 0; i < track.length; i++) {
    const now = track[i].late, was = track[i - 1]?.late
    if (!finite(now)) holes = true
    else if (finite(was)) grew += now >= was ? now - was : now
  }
  return holes && !grew ? null : grew
}

function streamingCheck(rows, samples, track, anomalies) {
  const title = 'The world is there ahead of the fast car'
  const driving = samples.filter((s, i) => s && rows[i].carId > 0)
  const late = lateSectors(track)
  const bad = anomalies?.filter((a) => UNREADY.includes(a.kind))
  const column = (name) => driving.map((s) => s[name]).filter((v) => finite(v))
  const detail = { drivingFrames: driving.length, lateSectors: late, anomalies: bad?.slice(0, 5).map((a) => ({ kind: a.kind, summary: a.summary })), worstWanted: Math.max(0, ...column('wanted')), worstStale: Math.max(0, ...column('stale')) }
  if (late > 0 || bad?.length) return check('night-streaming', title, 'fail', detail)
  if (!bad) return check('night-streaming', title, 'not-measured', { why: 'no flight recorder report', ...detail })
  if (late === null) return check('night-streaming', title, 'not-measured', { why: 'late sectors were not counted', ...detail })
  if (driving.length < BOUNDS.driveFrames) return check('night-streaming', title, 'not-measured', { why: `${driving.length} driving frames, need ${BOUNDS.driveFrames}`, ...detail })
  const share = sampledShare(rows, samples, (r) => r.carId > 0)
  if (share < BOUNDS.sampled) return check('night-streaming', title, 'not-measured', { why: tooFew(share), ...detail })
  return check('night-streaming', title, 'pass', detail)
}

function doorCheck(rows, samples, marks, track, changes) {
  const title = 'Through the door once each way: no flip-flop, no history reset'
  if (track.some((s) => s.separate)) return check('door-transitions', title, 'fail', { why: 'the separate room opened instead of the walk-in', changes })
  const flips = []
  for (let i = 1; i < changes.length; i++) {
    const ms = changes[i].at - changes[i - 1].at
    if (ms < BOUNDS.flipMs) flips.push({ at: changes[i].at, ms: round(ms, 1), to: changes[i].to })
  }
  const nearDoor = (now) => changes.some((c) => Math.abs(now - c.at) <= BOUNDS.flipMs)
  // (A cut the runner made is told by its mark; any other reset at the door is the doorway's.)
  const resets = rows.filter((r) => nearDoor(r.now) && !r.covered && (r.taaReset || r.cutBits) && !marks.some((m) => m.cut && r.now >= m.from && r.now <= m.to))
    .map((r) => ({ at: r.now, why: Object.entries(MOTION_CUT).filter(([, bit]) => r.cutBits & bit).map(([name]) => name) }))
  const judge = judgeable(rows, marks.filter((m) => m.cut))
  const judged = changes.map((c) => rows.filter((r, i) => judge[i] && Math.abs(r.now - c.at) <= BOUNDS.flipMs).length)
  const detail = { changes, flips, resets: resets.length, firstResets: resets.slice(0, 5), judgedFrames: judged }
  if (flips.length || resets.length) return check('door-transitions', title, 'fail', detail)
  if (!visit(changes)) return check('door-transitions', title, 'not-measured', { why: 'no walk in and out', ...detail })
  // (The runner walks in once and out once: any change past those two is the door's own.)
  if (changes.length > 2) return check('door-transitions', title, 'fail', { why: `${changes.length} changes for one walk in and out`, ...detail })
  if (Math.min(...judged) < BOUNDS.doorFrames) return check('door-transitions', title, 'not-measured', { why: `a door change with under ${BOUNDS.doorFrames} frames to judge`, ...detail })
  const share = sampledShare(rows, samples, inside(shopSpan(changes)))
  if (share < BOUNDS.sampled) return check('door-transitions', title, 'not-measured', { why: tooFew(share), ...detail })
  return check('door-transitions', title, 'pass', detail)
}

/** The shared eye check over the shop visit alone, so that the doorway's verdict is not lost among the drive's. */
function cameraCheck(dump, rows, samples, phases, marks, changes) {
  const title = 'No jerk of the eye through the door and inside'
  const span = shopSpan(changes)
  if (!span || !visit(changes)) return check('interior-camera', title, 'not-measured', { why: 'no walk in and out' })
  const col = dump.columns.indexOf('now')
  const part = { ...dump, rows: dump.rows.filter((row) => row[col] >= span.from && row[col] <= span.to), events: [], droppedRows: 0, droppedEvents: 0, slowAnswers: [] }
  // Only a scene change the runner made excuses the eye here: the pans and turns indoors are the camera under test.
  const eye = analyze({ dump: part, marks: marks.filter((m) => m.cut), phases }).checks.find((c) => c.id === 'eye-jerk')
  const { id, status, title: _, ...detail } = eye
  if (status !== 'pass') return check('interior-camera', title, status, detail)
  // The shared check's floor is met by the frames on the street: the frames indoors need their own.
  const judge = judgeable(rows, marks.filter((m) => m.cut))
  const indoors = rows.map((r, i) => i).filter((i) => samples[i]?.inside)
  const judgedIndoors = indoors.length ? indoors.filter((i) => judge[i]).length / indoors.length : 0
  const share = sampledShare(rows, samples, inside(span))
  if (share < BOUNDS.sampled) return check('interior-camera', title, 'not-measured', { ...detail, why: tooFew(share) })
  if (judgedIndoors < BOUNDS.judgedIndoors) return check('interior-camera', title, 'not-measured', { ...detail, why: `only ${Math.floor(judgedIndoors * 100)}% of the frames indoors can be judged` })
  return check('interior-camera', title, 'pass', { ...detail, judgedIndoors: round(judgedIndoors) })
}

function floorCheck(rows, samples, changes) {
  const title = 'The floor holds: no sinking, fall or teleport at the shop'
  const span = shopSpan(changes)
  if (!span || !visit(changes)) return check('floor-contact', title, 'not-measured', { why: 'no walk in and out' })
  const inSpan = rows.map((r, i) => ({ r, s: samples[i] })).filter(({ r }) => r.now >= span.from && r.now <= span.to && !(r.carId > 0))
  const faults = []
  let feet = 0, lowest = null, last = null
  const recent = []
  for (const { r, s } of inSpan) {
    if (finite(s?.x, s?.y, s?.z)) {
      feet++
      if (s.inside && finite(s.floorY)) {
        const below = s.floorY - s.y
        if (lowest === null || below > lowest) lowest = below
        if (below > BOUNDS.dropM) faults.push({ at: r.now, fault: 'under the floor', m: round(below) })
      }
      if (last && s !== last && s.now - last.now <= 100) {
        const step = Math.hypot(s.x - last.x, s.y - last.y, s.z - last.z)
        if (step > BOUNDS.stepM) faults.push({ at: r.now, fault: 'feet teleported', m: round(step) })
      }
      last = s
    }
    while (recent.length && r.now - recent[0].at > BOUNDS.dropMs) recent.shift()
    const now = { at: r.now, eye: r.eyeY, y: s?.y }
    for (const [name, key] of [['feet fell', 'y'], ['eye fell', 'eye']]) {
      const was = Math.max(...recent.map((q) => q[key]).filter((v) => finite(v)))
      if (finite(now[key], was) && was - now[key] > BOUNDS.dropM) faults.push({ at: r.now, fault: name, m: round(was - now[key]) })
    }
    recent.push(now)
  }
  const detail = { frames: inSpan.length, feetFrames: feet, faults: faults.length, first: faults.slice(0, 5), worstBelowFloorM: round(lowest) }
  if (faults.length) return check('floor-contact', title, 'fail', detail)
  const holes = inSpan.filter(({ r, s }) => !finite(s?.x, s?.y, s?.z, r.eyeY) || (s.inside && !finite(s.floorY))).length
  if (holes > 0.02 * inSpan.length || lowest === null) return check('floor-contact', title, 'not-measured', { why: `${holes} frames lack the feet, the eye or the floor`, ...detail })
  return check('floor-contact', title, 'pass', detail)
}

function readyCheck(rows, samples, track, changes, anomalies, pageErrors) {
  const title = 'The shop and its tiles are ready at the door'
  const span = shopSpan(changes)
  if (!span || !visit(changes)) return check('interior-ready', title, 'not-measured', { why: 'no walk in and out' })
  const inSpan = track.filter((s) => s.now >= span.from && s.now <= span.to)
  const unready = inSpan.filter((s) => !s.ready)
  // (An anomaly without a time on the rows' clock counts wherever it was.)
  const bad = anomalies?.filter((a) => [...UNREADY, 'pedestrian_glitch'].includes(a.kind) && !(a.atMs < span.from || a.atMs > span.to))
  const detail = { samples: inSpan.length, unreadyFrames: unready.length, anomalies: bad?.slice(0, 5).map((a) => ({ kind: a.kind, summary: a.summary })), pageErrors: pageErrors?.length }
  if (unready.length || bad?.length || pageErrors?.length) return check('interior-ready', title, 'fail', detail)
  if (!bad || !pageErrors) return check('interior-ready', title, 'not-measured', { why: 'no report or no page error count', ...detail })
  const share = sampledShare(rows, samples, inside(span))
  if (share < BOUNDS.sampled) return check('interior-ready', title, 'not-measured', { why: tooFew(share), ...detail })
  return check('interior-ready', title, 'pass', detail)
}

/** `dump`, `marks`, `phases`, `pageErrors`, `lateCompiles`, `anomalies`: as Action Slice 1's `analyze` (an anomaly may
 *  carry `atMs`, its time on the rows' clock). `track`: the runner's walk-in samples. `did`: what the runner got done. */
export function analyzeSlice2({ dump, marks = [], phases = [], track = [], pageErrors, lateCompiles, anomalies, did }) {
  if (dump?.schema !== MOTION_SCHEMA) throw new Error(`not a ${MOTION_SCHEMA} dump`)
  const merged = withWalkins(dump, track)
  const rows = readRows(merged, phases)
  const samples = join(rows, track)
  const changes = transitions(track)
  const landings = landingMarks(rows)
  const shared = analyze({ dump: merged, marks: [...marks, ...landings], phases, pageErrors, lateCompiles, anomalies })
  const checks = [
    playedCheck(rows, samples, track, changes, did),
    speedCheck(rows, samples),
    streamingCheck(rows, samples, track, anomalies),
    doorCheck(rows, samples, marks, track, changes),
    cameraCheck(merged, rows, samples, phases, marks, changes),
    floorCheck(rows, samples, changes),
    readyCheck(rows, samples, track, changes, anomalies, pageErrors),
    ...shared.checks,
  ]
  const verdict = checks.some((c) => c.status === 'fail') ? 'FAIL' : checks.some((c) => c.status === 'not-measured') ? 'INCOMPLETE' : 'PASS'
  return { verdict, checks, numbers: { ...shared.numbers, landingsExcused: landings.length }, notRecorded: shared.notRecorded }
}

/** Action Slice 1's summary, under this slice's name. */
export const markdownSlice2 = (result, meta) => markdown(result, meta).replace(/^# Action Slice 1:/, '# Gameplay Slice 2:')
