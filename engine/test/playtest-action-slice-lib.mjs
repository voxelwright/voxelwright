// The Action Slice 1 telemetry analyzer (#1924): reads the motion probe's rows (page/pace-probe.ts, `?motion=1`) and
// says what a player would have seen go wrong. Pure: no browser, no GPU. Unit tests: playtest-action-slice-unit.mjs.
//
// A check is `pass`, `fail` or `not-measured`. Missing data is never a pass. Bounds are what a person must get
// (AGENTS.md "Quality"), never multiples of the run's own numbers.
import { MOTION_CUT, MOTION_KEYS, MOTION_SCHEMA } from '../page/pace-probe.ts'

export const BOUNDS = {
  /** A driven car's drawn speed against its solver's speed, 1st and 99th percentile. */
  ratioLo: 0.8, ratioHi: 1.25,
  /** The solver's speed is its pose's travel over at least this much simulated time (s). */
  solverWindowS: 0.1,
  /** Below this (m/s) a car is not judged for smooth driving. */
  driveMs: 5,
  /** Drawn speed (m/s) under which a driving car stood still for that frame; under `-backMs` it went backwards. */
  standMs: 0.2, backMs: 0.05,
  /** Simulated seconds per wall second, over any window of `simWindowS`. */
  simRate: 0.98, simWindowS: 1,
  /** A mover tick out this long (s): the world stood still for it. */
  moverSilentS: 0.25,
  /** The share of the ridden car's frames that may lack a reading (its drive pose is awaited just after getting in). */
  missingShare: 0.02,
  /** A pose this far (m) from where its speed put it, with nothing touching it, is a snap. (Every frame is judged.) */
  snapM: 0.08,
  /** The eye this far (m) from where its last velocity put it, with no reason, is a jerk. */
  jerkM: 0.08,
  /** The furthest (m) the drive camera may step in one frame to keep a wall out of the picture. */
  roomM: 0.5,
  /** A body that changes what it shows and changes back within this (s) flickered. */
  toggleS: 0.5,
  /** A car's heading this far (degrees) from where its last turn rate put it, with nothing touching it, is a snap. */
  yawSnapDeg: 3,
  /** The dial changing by more than this (km/h) in a frame, or this much a second of a long frame (3 g), jumped. */
  dialJumpKmh: 5, dialRateKmhS: 108,
  /** The dial going one way and straight back within this (ms), each by this much (km/h: two mph), bounced. */
  dialBounceMs: 250, dialBounceKmh: 3,
  /** The dial against the solver's own travel over `dialWindowS`: off by more than this, or this share, is wrong. */
  dialOffKmh: 5, dialOffShare: 0.15, dialWindowS: 0.5,
  /** Frames the GPU was seen to finish, of the frames drawn. */
  reachedShare: 0.8,
  /** A frame this long (ms) is a stall. */
  stallMs: 150,
  /** Fewest samples a percentile or a worst case is believed from. */
  driveSamples: 200, snapSamples: 50, eyeSamples: 200,
}

/** A contact excuses a car's motion this long (ms) either side, and the eye this long after. */
const CONTACT_MS = 300
const EYE_CONTACT_MS = 500
/** On foot, a change of keys excuses the eye this long (ms). */
const KEY_MS = 250
/** The first of a recording (ms), while the histories it compares against do not exist. */
const WARMUP_MS = 1000
/** Cut reasons a real camera cut can have; the others drop the picture's history with the camera where it was. */
const CAMERA_CUTS = MOTION_CUT.invalid | MOTION_CUT.teleport | MOTION_CUT.turn | MOTION_CUT.fov

export const cutReasons = (bits) => Object.entries(MOTION_CUT).filter(([, bit]) => bits & bit).map(([name]) => name)

const finite = (...v) => v.every((x) => typeof x === 'number' && Number.isFinite(x))
const round = (x, n = 3) => (Number.isFinite(x) ? Number(x.toFixed(n)) : null)
const quantile = (sorted, q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] : NaN
const sorted = (values) => [...values].sort((a, b) => a - b)
const spread = (values) => {
  const s = sorted(values)
  return { n: s.length, min: round(s[0]), p01: round(quantile(s, 0.01)), p50: round(quantile(s, 0.5)), p99: round(quantile(s, 0.99)), max: round(s.at(-1)) }
}

/** The dump's rows as objects, `phase` named from the runner's spans. */
export function readRows(dump, phases = []) {
  return dump.rows.map((row) => {
    const r = Object.fromEntries(dump.columns.map((name, i) => [name, row[i]]))
    r.phase = phases.find((p) => r.now >= p.from && r.now < p.to)?.name ?? null
    return r
  })
}

/** Whether `t` (ms) lies in a mark the runner made: `{ name, from, to, cut? }`; `cut` marks a real scene change. */
const marked = (marks, t, cutOnly = false) => marks.some((m) => (!cutOnly || m.cut) && t >= m.from && t <= m.to)

/** When (ms) something touched which driven car: a strike, or cells it cut through (which strike nothing). A trace from
 *  before `ploughed` was recorded tells strikes alone. */
const contactTimes = (rows) => rows.filter((r) => r.carHits > 0 || (r.carId > 0 && r.ploughed > 0)).map((r) => ({ at: r.now, car: r.carId }))
/** Whether `car` (any, when left out: the eye's change of car is excused on its own) was touched round `t`. */
const near = (contacts, t, before, after, car) => contacts.some((c) => (car === undefined || c.car === car) && t >= c.at - before && t <= c.at + after)

/** The solver's speed (m/s) at row `i`, riding since row `from`: its travel over the last `solverWindowS` simulated. */
function solverSpeed(rows, from, i) {
  let simmed = 0, way = 0
  for (let j = i; j > from && simmed < BOUNDS.solverWindowS - 1e-4; j--) {
    const a = rows[j - 1], b = rows[j]
    if (!finite(a.solverX, a.solverY, a.solverZ, b.solverX, b.solverY, b.solverZ, b.steppedS)) return null
    simmed += b.steppedS
    way += Math.hypot(b.solverX - a.solverX, b.solverY - a.solverY, b.solverZ - a.solverZ)
  }
  return simmed >= BOUNDS.solverWindowS - 1e-4 ? way / simmed : null
}

/** For every row riding the same car as the one before: the drawn step, its speed along the way the solver moves.
 *  `speed` (m/s) is the solver's own: its pose's travel a simulated second. Not the dial's, which reads only the
 *  speed along the car's nose and would call a slide a fault. */
function carSteps(rows) {
  const steps = []
  let dir = null, from = 0
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (!(b.carId > 0) || a.carId !== b.carId) { dir = null; from = i; continue }
    if (finite(a.solverX, a.solverZ, b.solverX, b.solverZ)) {
      const d = [b.solverX - a.solverX, b.solverY - a.solverY, b.solverZ - a.solverZ]
      const len = Math.hypot(...d)
      if (len > 0.01) dir = d.map((v) => v / len)
    }
    const dt = (b.now - a.now) / 1000
    if (!(dt > 0) || !finite(a.drawnX, a.drawnY, a.drawnZ, b.drawnX, b.drawnY, b.drawnZ)) continue
    const speed = solverSpeed(rows, from, i)
    if (speed === null) continue
    let way = dir
    if (!way && finite(b.frontX, b.frontZ)) {
      const len = Math.hypot(b.frontX, b.frontZ) || 1
      way = [b.frontX / len, 0, b.frontZ / len]
    }
    if (!way) continue
    const moved = [b.drawnX - a.drawnX, b.drawnY - a.drawnY, b.drawnZ - a.drawnZ]
    steps.push({ i, a, b, dt, way, speed, drawn: (moved[0] * way[0] + moved[1] * way[1] + moved[2] * way[2]) / dt })
  }
  return steps
}

const check = (id, title, status, detail) => ({ id, title, status, ...detail })
const verdictOf = (bad) => (bad ? 'fail' : 'pass')

/**
 * Rows with nothing moving to simulate: no bodies, or answers without a step that end with no bodies left. The mover is
 * ticked for fire, water and its queues too, and those take no rigid step. Answers without a step that go on to steps,
 * or with someone at the wheel, are a world that stood still.
 * (A tick with every rigid body asleep is no such answer: the recorder counts the world time it advanced.)
 */
function restingRows(rows) {
  const resting = new Array(rows.length).fill(false)
  let ends = false
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (r.carId > 0 || r.waitingS > BOUNDS.moverSilentS) ends = false
    else if (r.bodies === 0) ends = true
    // (The last body comes to rest part way through a tick: that answer holds only the steps until then. A tick of two
    // frames at the most: a long one mostly lost is time lost.)
    // (With nothing left at its end, there was nothing more to simulate: 8 ms of a 50 ms tick, in a live run.)
    if (r.bodies !== 0 && r.steppedS !== 0 && r.askedS - r.steppedS > 1 / 30 + 1e-3) ends = false
    // Nothing loose before this tick or after it: the time it advanced is the world's own, fire and water, and is judged.
    // (Frames between its answers ask nothing and must not break the window.)
    const worldOnly = r.bodies === 0 && rows[i - 1]?.bodies === 0 && (r.steppedS > 0 || r.askedS === 0)
    resting[i] = ends && !worldOnly
    if (r.bodies !== 0 && r.steppedS !== 0) ends = false
  }
  return resting
}

/**
 * Rows behind the black cover of a move that teleported the player (recovery.ts: a respawn, an unstuck): the world waits
 * there for the new place's tiles, and nobody sees it. Only a covered run with a teleport cut counts, and only its
 * covered rows: a wait still out when the cover lifts is seen, and judged.
 */
function coveredMoves(rows) {
  const moved = new Array(rows.length).fill(false)
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].covered !== 1) continue
    let j = i, teleported = false
    for (; j < rows.length && rows[j].covered === 1; j++) teleported ||= Boolean(rows[j].cutBits & MOTION_CUT.teleport)
    if (teleported) moved.fill(true, i, j)
    i = j - 1
  }
  return moved
}

/** Simulated seconds per wall second over the `simWindowS` ending at each row; null until there is that much. A row
 *  `unseen` picks adds nothing: a window runs on across it, so what little is left after it at the end of play is judged
 *  too. */
function simRates(rows, unseen) {
  let from = 0, asked = 0, stepped = 0
  const resting = restingRows(rows)
  return rows.map((r, i) => {
    if (unseen?.[i]) return null
    if (resting[i] || r.paused || !(r.worldRate >= 0.999) || !finite(r.askedS, r.steppedS)) { from = i + 1; asked = 0; stepped = 0; return null }
    asked += r.askedS; stepped += r.steppedS
    // Drop rows from the front while what is left still spans a whole window.
    while (from < i && (unseen?.[from] || asked - rows[from].askedS >= BOUNDS.simWindowS)) {
      if (!unseen?.[from]) { asked -= rows[from].askedS; stepped -= rows[from].steppedS }
      from++
    }
    return asked < BOUNDS.simWindowS - 1e-6 ? null : stepped / asked
  })
}

function drivingCheck(rows, marks, contacts) {
  const driven = carSteps(rows).filter(({ b, speed, dt }) => speed >= BOUNDS.driveMs && !b.paused && b.worldRate >= 0.999 &&
    dt * 1000 < BOUNDS.stallMs && !near(contacts, b.now, CONTACT_MS, CONTACT_MS, b.carId) && !marked(marks, b.now, true))
  // In slow motion every drawn step is short for its wall time: that is `sim-rate`'s fault to tell, not a jerk here.
  const rates = simRates(rows)
  const judged = driven.filter((s) => !(rates[s.i] < BOUNDS.simRate))
  const ratios = judged.map((s) => s.drawn / s.speed)
  const backward = judged.filter((s) => s.drawn < -BOUNDS.backMs).length
  const standing = judged.filter((s) => Math.abs(s.drawn) < BOUNDS.standMs).length
  const ratio = spread(ratios), exact = sorted(ratios)
  const byPhase = {}
  for (const name of new Set(judged.map((s) => s.b.phase))) byPhase[name ?? 'unphased'] = spread(judged.filter((s) => s.b.phase === name).map((s) => s.drawn / s.speed))
  const detail = { samples: judged.length, leftForSimRate: driven.length - judged.length, backward, standing, ratio, byPhase }
  const title = 'Driving with nothing touching: drawn speed follows the solver'
  if (judged.length < BOUNDS.driveSamples) return check('drive-smooth', title, 'not-measured', { why: `${judged.length} driving frames, need ${BOUNDS.driveSamples}`, ...detail })
  // (Judged unrounded: 0.7996 is under 0.8.)
  return check('drive-smooth', title, verdictOf(backward > 0 || standing > 0 || !(quantile(exact, 0.01) >= BOUNDS.ratioLo) || !(quantile(exact, 0.99) <= BOUNDS.ratioHi)), detail)
}

/** A slow step's stages (page/step-stats.ts) for the report: its laps, and the core's counts that are not 0. */
function toldStages({ work, ...laps }) {
  const told = Object.fromEntries(Object.entries(laps).map(([k, v]) => [k, round(v, 1)]))
  return work ? { ...told, work: Object.fromEntries(Object.entries(work).filter(([, v]) => v !== 0)) } : told
}

/** Where a slow mover answer's time went: the largest share of it, by name. `elsewhere` is the rest of a step's wait:
 *  the worker busy before it took the ask in, or this page late to hear it. */
function slowest(slow, phases) {
  return slow.map((a) => {
    const rest = a.waitedMs === undefined ? 0 : a.waitedMs - a.ms - a.queueWaitMs
    const parts = { 'await ready': a.readyMs ?? 0, 'await here': a.waitHereMs, queued: a.queueWaitMs, support: a.supportMs, [a.kind]: a.ms - (a.readyMs ?? 0) - a.waitHereMs - a.supportMs, elsewhere: rest }
    const quiet = a.silent
    if (quiet) {
      // (A trace from before its parts were told has its whole time alone.)
      const { readyMs = 0, waitHereMs = 0, supportMs = 0 } = quiet, says = `${quiet.kind} (no answer)`
      parts[`${says}: await ready`] = readyMs
      parts[`${says}: await here`] = waitHereMs
      parts[`${says}: support`] = supportMs
      parts[says] = quiet.ms - readyMs - waitHereMs - supportMs
    }
    const [most] = Object.entries(parts).reduce((w, part) => (part[1] > w[1] ? part : w))
    const cost = Math.max(a.waitedMs ?? 0, a.ms + a.queueWaitMs, quiet?.ms ?? 0)
    const ms = (v) => (v === undefined ? undefined : round(v, 1))
    const spent = (t) => ({ kind: t.kind, ms: ms(t.ms), readyMs: ms(t.readyMs), waitHereMs: ms(t.waitHereMs), bayJumpCells: t.bayJumpCells, supportMs: ms(t.supportMs) })
    return { cost, told: { at: round(a.at, 1), phase: phases.find((p) => a.at >= p.from && a.at < p.to)?.name ?? null, most, waitedMs: ms(a.waitedMs), queueWaitMs: ms(a.queueWaitMs), ...spent(a), stages: a.stages && toldStages(a.stages), silent: quiet && { ...spent(quiet), keys: quiet.keys } } }
  }).sort((x, y) => y.cost - x.cost).slice(0, 8).map((s) => s.told)
}

function simRateCheck(rows, slow = [], phases = []) {
  const title = 'No slow motion: simulated time keeps up with the wall'
  let worst = null, windows = 0
  const unseen = coveredMoves(rows)
  const waiting = rows.filter((r, i) => !unseen[i] && !r.paused && r.waitingS > 0)
  const longest = waiting.reduce((w, r) => (!w || r.waitingS > w.waitingS ? r : w), null)
  const silent = longest !== null && longest.waitingS > BOUNDS.moverSilentS
  for (const [i, rate] of simRates(rows, unseen).entries()) {
    if (rate === null) continue
    windows++
    if (!worst || rate < worst.rate) worst = { rate, at: rows[i].now, phase: rows[i].phase }
  }
  const resting = restingRows(rows)
  // (Told, so that a pass hides nothing.)
  const hidden = rows.filter((r, i) => unseen[i])
  const coveredMove = hidden.length ? { rows: hidden.length, longestWaitS: round(Math.max(0, ...hidden.map((r) => r.waitingS ?? 0))), askedS: round(hidden.reduce((s, r) => s + (r.askedS ?? 0), 0), 2), steppedS: round(hidden.reduce((s, r) => s + (r.steppedS ?? 0), 0), 2) } : undefined
  const detail = { coveredMove, windows, restingS: round(rows.reduce((s, r, i) => s + (resting[i] ? r.askedS ?? 0 : 0), 0), 2), worstRate: worst && round(worst.rate, 4), worstAt: worst?.at, worstPhase: worst?.phase, longestWaitS: longest ? round(longest.waitingS) : 0, silentAt: silent ? longest.now : undefined, slowAnswers: slow.length, slowest: slowest(slow, phases) }
  if (silent) return check('sim-rate', title, 'fail', detail)
  if (!windows) return check('sim-rate', title, 'not-measured', { why: 'no second of answered mover ticks', ...detail })
  return check('sim-rate', title, verdictOf(worst.rate < BOUNDS.simRate), detail)
}

function snapCheck(rows, marks, contacts) {
  const title = 'No pose snap'
  const free = [], touched = []
  const rates = simRates(rows)
  let worst = null, leftForSimRate = 0
  for (const s of carSteps(rows)) {
    const { a, b, dt, way } = s
    if (b.paused || s.speed < 1 || dt * 1000 >= BOUNDS.stallMs || marked(marks, b.now, true)) continue
    // (In slow motion every step falls short of speed times wall time: `sim-rate`'s fault.)
    if (rates[s.i] < BOUNDS.simRate) { leftForSimRate++; continue }
    const speed = s.speed
    const off = Math.hypot(b.drawnX - (a.drawnX + way[0] * speed * dt), b.drawnY - (a.drawnY + way[1] * speed * dt), b.drawnZ - (a.drawnZ + way[2] * speed * dt))
    if (near(contacts, b.now, CONTACT_MS, CONTACT_MS, b.carId)) touched.push(off)
    else {
      free.push(off)
      if (!worst || off > worst.m) worst = { m: off, at: b.now, phase: b.phase, kmh: b.kmh }
    }
  }
  const detail = { leftForSimRate, noContactM: spread(free), contactM: spread(touched), worstNoContact: worst && { ...worst, m: round(worst.m), kmh: round(worst.kmh, 1) } }
  if (free.length < BOUNDS.snapSamples) return check('pose-snap', title, 'not-measured', { why: `${free.length} frames driving free, need ${BOUNDS.snapSamples}`, ...detail })
  return check('pose-snap', title, verdictOf(worst.m > BOUNDS.snapM), detail)
}

const SPACE = 1 << MOTION_KEYS.indexOf('Space')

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
      if (!good(first, before, c) || sideways(first, before, c) > BOUNDS.jerkM) break
      // (A landing only slows the fall: the eye goes no further down than the frame before would take it, and not back up.)
      const rise = c.eyeY - before.eyeY, reach = Math.max(0, -speed(first, before, 'eyeY')) * ((c.now - before.now) / 1000) + 0.02
      if (rise > 0.01 || rise < -reach) break
      marks.push({ name: 'landing', from: c.now - 0.5, to: c.now + 0.5 })
    }
    open = false
  }
  return marks
}

/** The second difference of a place over three rows: how far (m) it is from where its last velocity put it. */
const jerkBy = (p, a, b, dt, was, at) => ['X', 'Y', 'Z'].map((k) => at(b, k) - at(a, k) - ((at(a, k) - at(p, k)) / was) * dt)
const jerkOf = (...args) => Math.hypot(...jerkBy(...args))
/**
 * The same of an eye round its car, as it swings: how far out, how high and how far round it is, each against its own last
 * speed. A steady swing round a spinning car is no jerk, though the eye's path bends 0.7 m off a straight line in a frame.
 * Null where it does not swing. One measure for a frame, never the smaller of the two: each hid what the other saw.
 */
const SWING_RAD = 3 * Math.PI / 180
function swingBy(p, a, b, dt, was) {
  const [P, A, B] = [p, a, b].map((r) => ({ x: r.eyeX - r.drawnX, y: r.eyeY - r.drawnY, z: r.eyeZ - r.drawnZ }))
  const [rp, ra, rb] = [P, A, B].map((v) => Math.hypot(v.x, v.z))
  if (Math.min(rp, ra, rb) < 1) return null
  const round = (u, v) => Math.atan2(u.x * v.z - u.z * v.x, u.x * v.x + u.z * v.z), k = dt / was, before = round(P, A), now = round(A, B)
  if (Math.min(Math.abs(before), Math.abs(now)) < SWING_RAD) return null
  return { by: [rb - ra - (ra - rp) * k, B.y - A.y - (A.y - P.y) * k, rb * (now - before * k)], way: [ra, A.y, 0] }
}

/**
 * At the wheel the eye is judged against the car it follows: the car's own jerks are `pose-snap`'s and `sim-rate`'s to
 * tell, and are only counted here; but `pose-snap` does not judge a car that all but stands, so there the solver must
 * have moved it. What the drive camera says it did on purpose is taken off: its shake, whole, and its coming in for what
 * stands behind the car, up to `roomM` a frame and only along the way between the eye and the car.
 */
const told = (values) => ({ n: values.length, worstM: values.length ? round(Math.max(...values)) : 0 })

function eyeCheck(rows, marks, contacts) {
  const title = 'No unexplained jerk of the eye'
  const start = rows[0]?.now ?? 0
  const jerks = [], withCar = [], shaken = [], cleared = []
  let rideFrom = 0, samples = 0, keysAt = -Infinity, rideAt = -Infinity
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (!b.carId && !a.carId && a.keys !== b.keys) keysAt = b.now
    if (a.carId !== b.carId) { rideAt = b.now; rideFrom = i }
    if (i < 2 || b.now - start < WARMUP_MS) continue
    const p = rows[i - 2]
    const dt = b.now - a.now, was = a.now - p.now
    if (!(dt > 0 && was > 0) || dt > 100 || was > 100 || b.paused || !finite(p.eyeX, a.eyeX, b.eyeX, p.eyeY, a.eyeY, b.eyeY, p.eyeZ, a.eyeZ, b.eyeZ)) continue
    samples++
    const inWorld = jerkOf(p, a, b, dt, was, (r, k) => r[`eye${k}`])
    const driving = b.carId > 0 && a.carId === b.carId && p.carId === b.carId && finite(p.drawnX, p.drawnY, p.drawnZ, a.drawnX, a.drawnY, a.drawnZ, b.drawnX, b.drawnY, b.drawnZ)
    const swung = driving ? swingBy(p, a, b, dt, was) : null, swing = swung && Math.hypot(...swung.by)
    // (An eye that leaves its swing for a frame can move straight on just then: told by the swing, if the car went smoothly.)
    if (inWorld <= BOUNDS.jerkM && !(swing > BOUNDS.jerkM && jerkOf(p, a, b, dt, was, (r, k) => r[`drawn${k}`]) <= BOUNDS.jerkM)) continue
    const off = !driving ? inWorld : swing ?? jerkOf(p, a, b, dt, was, (r, k) => r[`eye${k}`] - r[`drawn${k}`])
    if (near(contacts, b.now, 50, EYE_CONTACT_MS) || marked(marks, b.now) || b.now - keysAt <= KEY_MS || b.now - rideAt <= EYE_CONTACT_MS) continue
    if (b.covered || a.covered) continue
    if (off <= BOUNDS.jerkM) {
      // Use the same travel speed as pose-snap. A sideways slide reads zero along the nose
      // while the solver advances metres, often answering one frame late.
      const slow = (solverSpeed(rows, rideFrom, i) ?? b.kmh / 3.6) < 1 && finite(p.solverX, p.solverY, p.solverZ, a.solverX, a.solverY, a.solverZ, b.solverX, b.solverY, b.solverZ)
      const unasked = slow ? jerkOf(p, a, b, dt, was, (r, k) => r[`drawn${k}`] - r[`solver${k}`]) : 0
      if (unasked <= BOUNDS.jerkM) { withCar.push(inWorld); continue }
      jerks.push({ at: b.now, m: round(inWorld), phase: b.phase, riding: true, indoors: b.indoors === 1, withCar: true })
      continue
    }
    if (driving && finite(p.shake, a.shake, b.shake, p.room, a.room, b.room)) {
      // (Each of the three eyes may be out by its own frame's shake.)
      const shake = b.shake + a.shake * (1 + dt / was) + p.shake * (dt / was)
      if (off <= BOUNDS.jerkM + shake) { shaken.push(off); continue }
      const reach = Math.hypot(b.eyeX - b.drawnX, b.eyeY - b.drawnY, b.eyeZ - b.drawnZ) / Math.max(b.room, 0.1)
      const room = Math.abs(b.room - a.room - ((a.room - p.room) / was) * dt) * reach
      const { by, way } = swung ?? { by: jerkBy(p, a, b, dt, was, (r, k) => r[`eye${k}`] - r[`drawn${k}`]), way: ['X', 'Y', 'Z'].map((k) => a[`eye${k}`] - a[`drawn${k}`]) }
      const far = Math.hypot(...way) || 1
      const along = Math.abs(by.reduce((sum, v, k) => sum + (v * way[k]) / far, 0)), aside = Math.sqrt(Math.max(0, by.reduce((sum, v) => sum + v * v, 0) - along * along))
      // (It comes in towards a point over the roof, not the car's middle: up to 20 degrees off this way.)
      // What is left once the change of room is taken off it is judged like any other jerk.
      const cameIn = Math.min(along, room), left = Math.hypot(along - cameIn, Math.max(0, aside - cameIn * 0.36))
      if (along <= BOUNDS.roomM + shake && left <= BOUNDS.jerkM + shake) { cleared.push(off); continue }
    }
    jerks.push({ at: b.now, m: round(off), phase: b.phase, riding: b.carId > 0, indoors: b.indoors === 1 })
  }
  const worst = jerks.reduce((w, j) => (!w || j.m > w.m ? j : w), null)
  const detail = { samples, jerks: jerks.length, worst, first: jerks.slice(0, 10), excused: { carJerkedWithEye: told(withCar), shake: told(shaken), clearance: told(cleared) } }
  if (samples < BOUNDS.eyeSamples) return check('eye-jerk', title, 'not-measured', { why: `${samples} frames, need ${BOUNDS.eyeSamples}`, ...detail })
  return check('eye-jerk', title, verdictOf(jerks.length > 0), detail)
}

function historyCheck(rows, marks) {
  const title = 'The picture keeps its history except on a real camera cut'
  const start = rows[0]?.now ?? 0
  const bad = [], reasons = {}
  let samples = 0, covered = 0
  for (const r of rows) {
    if (r.now - start < WARMUP_MS || !finite(r.taaReset, r.cutBits)) continue
    samples++
    if (!r.taaReset && !r.cutBits) continue
    // (The player is moved behind a covered screen, told by the page itself: nobody sees that picture's history go.)
    if (r.covered) { covered++; continue }
    // (A cut bit drops history with TAA off too: frame-scene.ts resets the march's and the reflections' on `cameraCut`.)
    // A scene change the runner made excuses a camera cut, never a change of what the marcher draws with.
    if (r.cutBits && !(r.cutBits & ~CAMERA_CUTS) && marked(marks, r.now, true)) continue
    const why = r.cutBits ? cutReasons(r.cutBits) : ['unknown']
    for (const name of why) reasons[name] = (reasons[name] ?? 0) + 1
    bad.push({ at: r.now, why, phase: r.phase })
  }
  const detail = { samples, resets: bad.length, behindCover: covered, reasons, first: bad.slice(0, 10) }
  if (samples < BOUNDS.eyeSamples) return check('taa-reset', title, 'not-measured', { why: `${samples} frames with a cut reading, need ${BOUNDS.eyeSamples}`, ...detail })
  return check('taa-reset', title, verdictOf(bad.length > 0), detail)
}

function bodyCheck(events, marks) {
  const title = 'No body flickers: what it shows does not toggle back'
  const bodies = new Map()
  for (const [now, key, channel, value] of events) {
    const id = `${channel}:${key}`
    let had = bodies.get(id)
    if (!had) bodies.set(id, (had = []))
    had.push({ now, value })
  }
  const flickers = [], atEdge = []
  for (const [id, seen] of bodies) {
    const [channel, key] = id.split(':').map(Number)
    for (let n = 2; n < seen.length; n++) {
      const [a, b, c] = [seen[n - 2], seen[n - 1], seen[n]]
      // (Gone from the picture itself and back is a flicker whatever it comes back as.)
      if ((c.value !== a.value && !(channel === 0 && b.value === -2)) || c.now - b.now >= BOUNDS.toggleS * 1000 || marked(marks, b.now, true) || marked(marks, c.now, true)) continue
      const toggle = { at: b.now, key, channel: channel === 0 ? 'level' : 'look', from: a.value, to: b.value, ms: round(c.now - b.now, 1) }
      // A car that leaves over the screen's edge and comes back, or peeps in and leaves, is the edge: told apart, not
      // failed. One gone from the picture itself (-2) is a flicker either way round.
      if (channel === 0 && (b.value === -1 || a.value === -1)) atEdge.push(toggle)
      else flickers.push(toggle)
    }
  }
  flickers.sort((x, y) => x.at - y.at)
  atEdge.sort((x, y) => x.at - y.at)
  const detail = { bodies: bodies.size, flickers: flickers.length, first: flickers.slice(0, 10), goneAndBackAtEdge: atEdge.length, firstAtEdge: atEdge.slice(0, 5) }
  if (!bodies.size) return check('body-flicker', title, 'not-measured', { why: 'no body was watched', ...detail })
  return check('body-flicker', title, verdictOf(flickers.length > 0), detail)
}

const EVERY_FRAME = ['now', 'simDt', 'drawDt', 'worldRate', 'paused', 'askedS', 'steppedS', 'answers', 'waitingS', 'bodies', 'carId', 'carHits', 'eyeX', 'eyeY', 'eyeZ', 'yaw', 'pitch', 'keys', 'taaReset', 'cutBits', 'covered']
const EVERY_RIDING_FRAME = ['drawnX', 'drawnY', 'drawnZ', 'solverX', 'solverY', 'solverZ', 'frontX', 'frontZ', 'solverFrontX', 'solverFrontZ', 'kmh', 'shownSpeed', 'shake', 'room']

/** A check that skips the frames it cannot read would pass a trace with holes: the holes are judged here. */
function coverageCheck(rows) {
  const title = 'Every reading was taken'
  const riding = rows.filter((r) => r.carId > 0)
  const missing = {}
  for (const [columns, among, share] of [[EVERY_FRAME, rows, 0], [EVERY_RIDING_FRAME, riding, BOUNDS.missingShare]]) {
    for (const name of columns) {
      const n = among.filter((r) => !finite(r[name])).length
      if (n > share * among.length) missing[name] = n
    }
  }
  const names = Object.keys(missing)
  const detail = { frames: rows.length, ridingFrames: riding.length, missing }
  if (!rows.length || names.length) return check('coverage', title, 'not-measured', { why: names.length ? `frames lack ${names.join(', ')}` : 'no frames', ...detail })
  return check('coverage', title, 'pass', detail)
}

/** Whether the session did what Action Slice 1 asks: a clean stretch of one part of it is not the slice. */
function sliceCheck(rows, did) {
  const title = 'Action Slice 1 was played through'
  const phase = (name) => rows.filter((r) => r.phase === name)
  const problems = []
  if (did.mount !== 'F') problems.push('F did not get into the car')
  for (const name of ['cruise', 'crash']) {
    const p = phase(name)
    if (!p.length || p.filter((r) => r.carId > 0).length < 0.9 * p.length) problems.push(`not at the wheel through ${name}`)
  }
  if (!phase('cruise').some((r) => Math.abs(r.kmh ?? 0) >= 30)) problems.push('the cruise never reached 30 km/h')
  if (!phase('crash').some((r) => r.carHits > 0)) problems.push('nothing was hit in the crash phase')
  if (did.dismount !== 'F') problems.push('F did not get out')
  const fired = did.rockets?.fired ?? []
  if (fired.filter((kind) => kind !== 'street').length < 3) problems.push('fewer than three rockets had something to aim at')
  if (!fired.includes('car')) problems.push('no rocket was aimed at a car')
  if (!fired.includes('wall')) problems.push('no rocket was aimed at a building')
  // (A session from before the tools were told has none to check.)
  const { tools, landed } = did.rockets ?? {}
  for (const tool of ['Rocket', 'Big charge']) {
    if (!tools) break
    if (!tools.includes(tool)) problems.push(`no shot of the ${tool}`)
    // (A charge aimed at nothing the pick finds sets nothing off.)
    else if (!tools.some((t, i) => t === tool && (!landed || landed[i] === true))) problems.push(`no shot of the ${tool} went off`)
  }
  if (!(did.blasts >= 2)) problems.push(`${did.blasts ?? 'no count of'} blasts`)
  if (problems.length) return check('slice-played', title, 'not-measured', { why: problems.join('; '), problems })
  return check('slice-played', title, 'pass', { blasts: did.blasts })
}

function stallCheck(rows, anomalies) {
  const title = 'No stall in play'
  const gaps = []
  for (let i = 1; i < rows.length; i++) {
    const ms = rows[i].now - rows[i - 1].now
    if (ms > BOUNDS.stallMs && !rows[i].paused && !rows[i - 1].paused) gaps.push({ at: rows[i].now, ms: round(ms, 1), phase: rows[i].phase })
  }
  const told = (anomalies ?? []).filter((a) => a.kind === 'frame_stall' && a.behindLoader === false).map((a) => ({ summary: a.summary }))
  const detail = { frames: rows.length, gaps: gaps.length, worst: gaps.reduce((w, g) => (!w || g.ms > w.ms ? g : w), null), first: gaps.slice(0, 10), recorderStalls: told.length, recorder: told.slice(0, 5) }
  if (rows.length < 2) return check('stalls', title, 'not-measured', { why: 'no frames', ...detail })
  return check('stalls', title, verdictOf(gaps.length > 0 || told.length > 0), detail)
}

function countCheck(id, title, count, detail = {}) {
  if (!Number.isFinite(count)) return check(id, title, 'not-measured', { why: 'not read', ...detail })
  return check(id, title, verdictOf(count > 0), { count, ...detail })
}

const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
const DEG = 180 / Math.PI

function yawCheck(rows, marks, contacts) {
  const title = 'No snap of the car\'s heading'
  const heading = (r) => Math.atan2(r.frontX, r.frontZ)
  const free = [], touched = [], lead = []
  let worst = null
  for (let i = 2; i < rows.length; i++) {
    const p = rows[i - 2], a = rows[i - 1], b = rows[i]
    if (!(b.carId > 0) || a.carId !== b.carId || p.carId !== b.carId || !finite(p.frontX, p.frontZ, a.frontX, a.frontZ, b.frontX, b.frontZ)) continue
    if (finite(b.solverFrontX, b.solverFrontZ)) lead.push(Math.abs(wrap(heading(b) - Math.atan2(b.solverFrontX, b.solverFrontZ))) * DEG)
    const dt = b.now - a.now, was = a.now - p.now
    if (!(dt > 0 && was > 0) || dt >= BOUNDS.stallMs || was >= BOUNDS.stallMs || b.paused || marked(marks, b.now, true)) continue
    const off = Math.abs(wrap(heading(b) - heading(a) - (wrap(heading(a) - heading(p)) / was) * dt)) * DEG
    if (near(contacts, b.now, CONTACT_MS, CONTACT_MS, b.carId)) touched.push(off)
    else {
      free.push(off)
      if (!worst || off > worst.deg) worst = { deg: off, at: b.now, phase: b.phase, kmh: b.kmh }
    }
  }
  const detail = { noContactDeg: spread(free), contactDeg: spread(touched), drawnAgainstSolverDeg: spread(lead), worstNoContact: worst && { ...worst, deg: round(worst.deg), kmh: round(worst.kmh, 1) } }
  if (free.length < BOUNDS.snapSamples) return check('yaw-snap', title, 'not-measured', { why: `${free.length} frames driving free, need ${BOUNDS.snapSamples}`, ...detail })
  return check('yaw-snap', title, verdictOf(worst.deg > BOUNDS.yawSnapDeg), detail)
}

/** How far (ms) a bounce of the dial looks for a strike or cells cut through. Wider than `CONTACT_MS`: one nearer than that
 *  excuses the dial, so a bounce that is told never has one. */
const BOUNCE_CONTACT_MS = 1000

/** What the dial shows, in km/h. */
const dialKmh = (r) => r.shownSpeed * (r.shownMph ? 1.609344 : 1)

/**
 * A bounce of the dial, so that the report alone tells a crash from a fault of the display: what it showed before its first
 * move, after it, before the move back and after that, where it turned (the furthest it got on any frame between, one
 * that a contact excused too), and what touched the car about then. `first`: the first move, at row `first.i`; `i`: the row
 * of the move back. `cars`: only where the player changed cars between the two, which is no bounce of one dial.
 */
function bounceTold(rows, first, i) {
  const b = rows[i], a = rows[first.i]
  // (In one unit, the last frame's, should the player have changed it on the way.)
  const shown = (r) => (Boolean(r.shownMph) === Boolean(b.shownMph) ? r.shownSpeed : round(dialKmh(r) / (b.shownMph ? 1.609344 : 1), 1))
  const ours = (r) => r.carId === a.carId || r.carId === b.carId
  const peak = first.change > 0
  let turn = a
  for (let j = first.i + 1; j < i; j++) if (ours(rows[j]) && finite(rows[j].shownSpeed) && (peak ? dialKmh(rows[j]) > dialKmh(turn) : dialKmh(rows[j]) < dialKmh(turn))) turn = rows[j]
  const about = (ms) => rows.filter((r) => ours(r) && r.now >= first.at - ms && r.now <= b.now + ms)
  // (A trace that never read it has no count, not a count of none.)
  const told = (key, among) => { const read = among.filter((r) => finite(r[key])); return read.length ? read.map((r) => r[key]) : null }
  const sum = (values) => values && values.reduce((n, v) => n + v, 0)
  const touches = told('touches', about(CONTACT_MS)), struck = about(BOUNCE_CONTACT_MS)
  const apart = struck.filter((r) => r.carHits > 0 || r.ploughed > 0).map((r) => Math.max(first.at - r.now, r.now - b.now, 0))
  return {
    at: b.now, unit: b.shownMph ? 'mph' : 'km/h', shown: [rows[first.i - 1], a, rows[i - 1], b].map(shown),
    turn: { [peak ? 'peak' : 'low']: shown(turn), at: turn.now },
    ...(a.carId !== b.carId && { cars: [a.carId, b.carId] }),
    nearby: {
      touches: { withinMs: CONTACT_MS, most: touches && Math.max(...touches), frames: touches && touches.filter((n) => n > 0).length, of: touches ? touches.length : 0 },
      contacts: { withinMs: BOUNCE_CONTACT_MS, carHits: sum(told('carHits', struck)), ploughed: sum(told('ploughed', struck)), nearestMs: apart.length ? round(Math.min(...apart), 1) : null },
    },
    phase: b.phase,
  }
}

// A car sliding sideways can turn through zero on the dial at full road speed. Project the same
// solver displacement onto the two solver headings. Only credit a turn if both displayed digits
// match the motor exactly and both projections agree with it to one display unit (step vs instant).
function dialTurn(a, b) {
  if (!(b.steppedS > 0 && a.carId === b.carId) || !finite(a.solverX, a.solverZ, b.solverX, b.solverZ)) return null
  const x = b.solverX - a.solverX, z = b.solverZ - a.solverZ
  const along = (r) => {
    const unit = r.shownMph ? 1.609344 : 1
    if (!finite(r.solverFrontX, r.solverFrontZ, r.kmh) || r.shownSpeed !== Math.round(r.kmh / unit)) return NaN
    const speed = (x * r.solverFrontX + z * r.solverFrontZ) * 3.6 / (Math.hypot(r.solverFrontX, r.solverFrontZ) * b.steppedS)
    return Math.abs(Math.abs(speed) - r.kmh) <= unit ? speed : NaN
  }
  const before = along(a), after = along(b)
  return finite(before, after) ? { before, after } : null
}

function crossedZero(rows, first, end) {
  if (first.change >= 0) return false
  let start, last
  for (let j = first.i; j <= end; j++) {
    const turn = dialTurn(rows[j - 1], rows[j])
    if (!turn) return false
    start ??= turn.before
    // Require the nose to keep turning through the travel direction, never to turn back.
    if ((turn.after - turn.before) * start >= 0) return false
    last = turn.after
  }
  return start * last < 0
}

function dialCheck(rows, contacts) {
  const title = 'The speedometer reads the speed, without bouncing'
  const jumps = [], bounces = [], wrong = []
  let samples = 0, from = 0, moved = null, turningJumps = 0, reversals = 0
  const read = (r) => r.carId > 0 && !r.paused && finite(r.shownSpeed)
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (!read(b) || !read(a) || a.carId !== b.carId) { from = i; continue }
    const dt = (b.now - a.now) / 1000
    if (dt * 1000 >= BOUNDS.stallMs) { from = i; continue }
    if (near(contacts, b.now, CONTACT_MS, CONTACT_MS, b.carId)) { from = i; continue }
    samples++
    const change = dialKmh(b) - dialKmh(a)
    const limit = Math.max(BOUNDS.dialJumpKmh, BOUNDS.dialRateKmhS * dt)
    if (Math.abs(change) > limit) {
      const turn = dialTurn(a, b)
      if (turn && Math.abs(change - (Math.abs(turn.after) - Math.abs(turn.before))) <= limit) turningJumps++
      else jumps.push({ at: b.now, from: a.shownSpeed, to: b.shownSpeed, phase: b.phase })
    }
    if (Math.abs(change) >= BOUNDS.dialBounceKmh) {
      if (moved && Math.sign(change) !== Math.sign(moved.change) && b.now - moved.at <= BOUNDS.dialBounceMs) {
        if (crossedZero(rows, moved, i)) reversals++
        else bounces.push(bounceTold(rows, moved, i))
      }
      moved = { at: b.now, change, i }
    }
    // Both sides averaged over the same span, so that speeding up and braking cancel.
    while (from < i - 1 && (b.now - rows[from + 1].now) / 1000 >= BOUNDS.dialWindowS) from++
    const first = rows[from]
    if ((b.now - first.now) / 1000 < BOUNDS.dialWindowS) continue
    // Each step's travel along the nose of its own row, as the dial reads: a slide is not a wrong reading, and nor is a
    // turn. (The whole chord along the last nose alone read a drift through 65 degrees as half the speed.) The solver's
    // own nose where recorded: the drawn one runs ahead of the pose the dial is read with, by degrees in a spin.
    // (A row without its pose or nose is stepped over: the next one's travel and time run from the last that had them.)
    let simmed = 0, shown = 0, way = 0, last = null, pending = 0
    for (let j = from; j <= i; j++) {
      const q = rows[j]
      if (j > from) { pending += q.steppedS ?? 0; shown += (dialKmh(q) + dialKmh(rows[j - 1])) / 2 }
      const [x, z] = finite(q.solverFrontX, q.solverFrontZ) ? [q.solverFrontX, q.solverFrontZ] : [q.frontX, q.frontZ]
      if (!finite(q.solverX, q.solverZ, x, z) || !Math.hypot(x, z)) continue
      if (last) {
        simmed += pending
        way += Math.abs((q.solverX - last.solverX) * x + (q.solverZ - last.solverZ) * z) / Math.hypot(x, z)
      }
      last = q
      pending = 0
    }
    if (!(simmed > 0.2)) continue
    shown /= i - from
    const solver = (way / simmed) * 3.6
    if (Math.abs(shown - solver) > Math.max(BOUNDS.dialOffKmh, BOUNDS.dialOffShare * solver)) wrong.push({ at: b.now, shownKmh: round(shown, 1), solverKmh: round(solver, 1), phase: b.phase })
  }
  const detail = { samples, turningJumps, reversals, jumps: jumps.length, bounces: bounces.length, wrongFrames: wrong.length, firstJumps: jumps.slice(0, 10), firstBounces: bounces.slice(0, 10), firstWrong: wrong.slice(0, 5) }
  if (samples < BOUNDS.driveSamples) return check('speedometer', title, 'not-measured', { why: `${samples} frames with a dial, need ${BOUNDS.driveSamples}`, ...detail })
  return check('speedometer', title, verdictOf(jumps.length > 0 || bounces.length > 0 || wrong.length > 0), detail)
}

/** Drawn frames against those the GPU was seen to finish: a count of frames is no proof a picture was shown. */
function reachedCheck(rows) {
  const title = 'Counted frames reach the GPU\'s finish one by one'
  const told = rows.filter((r) => finite(r.gpuDone, r.gpuDoneAt))
  if (told.length < BOUNDS.eyeSamples) return check('frames-reached', title, 'not-measured', { why: `${told.length} frames with a GPU answer, need ${BOUNDS.eyeSamples}` })
  const drawn = told.at(-1).frame - told[0].frame + 1
  const instants = new Set(told.map((r) => r.gpuDoneAt)).size
  const seconds = (told.at(-1).now - told[0].now) / 1000
  const share = instants / drawn
  const behind = Math.max(...told.map((r) => r.submitted - r.gpuDone))
  return check('frames-reached', title, verdictOf(share < BOUNDS.reachedShare), {
    drawn, finishedApart: instants, share: round(share), drawnPerS: round(drawn / seconds, 1), finishedPerS: round(instants / seconds, 1), mostBehind: behind,
    notMeasured: 'what the display showed',
  })
}

/** How the drawn car led its solver pose, in mover ticks of travel (the extrapolation), and how old answers were. */
function numbers(rows) {
  const lead = []
  let step = null
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (!(b.carId > 0) || a.carId !== b.carId || !finite(a.solverX, b.solverX, b.drawnX)) { step = null; continue }
    const d = [b.solverX - a.solverX, b.solverY - a.solverY, b.solverZ - a.solverZ]
    if (Math.hypot(...d) > 0.01) step = d
    if (step) lead.push(((b.drawnX - b.solverX) * step[0] + (b.drawnY - b.solverY) * step[1] + (b.drawnZ - b.solverZ) * step[2]) / (step[0] ** 2 + step[1] ** 2 + step[2] ** 2))
  }
  const gaps = rows.slice(1).map((r, i) => r.now - rows[i].now)
  const column = (name) => rows.map((r) => r[name]).filter((v) => finite(v))
  return {
    frames: rows.length, frameMs: spread(gaps), skippedDraws: column('skipped').reduce((s, v) => s + v, 0),
    answerAgeMs: spread(column('answerAgeMs')), bodies: spread(column('bodies')),
    extrapolation: { ...spread(lead), clamped: lead.filter((k) => k >= 1.99).length },
    contacts: rows.filter((r) => r.carHits > 0).length, ploughFrames: rows.filter((r) => r.carId > 0 && r.ploughed > 0).length, topKmh: round(Math.max(0, ...column('kmh').map(Math.abs)), 1),
  }
}

/**
 * The trace as play ended at `endMs` (the rows' clock): the probe records on while the runner reads the page, and what
 * the runner's own reading stalls is no stall of play. The first frame after the end is kept when play had already
 * waited for it longer than a stall. An anomaly is dropped only when it began after the end (`atMs`: its time on the
 * rows' clock, at the end of its gap); one without a time is kept.
 */
export function upTo(endMs, dump, anomalies) {
  if (!finite(endMs)) return { dump, anomalies }
  const at = dump.columns.indexOf('now')
  const past = dump.rows.findIndex((row) => row[at] > endMs)
  const owed = past > 0 && endMs - dump.rows[past - 1][at] > BOUNDS.stallMs ? 1 : 0
  return {
    dump: { ...dump, rows: past < 0 ? dump.rows : dump.rows.slice(0, past + owed), events: dump.events.filter(([now]) => now <= endMs), slowAnswers: dump.slowAnswers?.filter((a) => !(a.at > endMs)) },
    anomalies: anomalies?.filter((a) => !(a.atMs - (a.detail?.gapMs ?? 0) > endMs)),
  }
}

/** `dump`: the page's `__motion.dump()`. `marks`: what the runner did itself. `pageErrors`, `lateCompiles`,
 *  `anomalies` (the flight recorder's, from the recording on): left out means not measured. `did`: what the runner got
 *  done, given when the whole slice was meant to be played. `endMs`: when play ended (`upTo`). */
export function analyze({ dump: recorded, marks = [], phases = [], pageErrors, lateCompiles, anomalies: reported, did, endMs }) {
  if (recorded?.schema !== MOTION_SCHEMA) throw new Error(`not a ${MOTION_SCHEMA} dump`)
  const { dump, anomalies } = upTo(endMs, recorded, reported)
  const rows = readRows(dump, phases)
  const contacts = contactTimes(rows)
  const checks = [
    ...(did ? [sliceCheck(rows, did)] : []),
    coverageCheck(rows),
    drivingCheck(rows, marks, contacts),
    simRateCheck(rows, dump.slowAnswers, phases),
    snapCheck(rows, marks, contacts),
    yawCheck(rows, marks, contacts),
    dialCheck(rows, contacts),
    reachedCheck(rows),
    // (Action Slice 1's runner hops when stuck, and lands. Gameplay Slice 2 marks its own landings.)
    eyeCheck(rows, did ? [...marks, ...landingMarks(rows)] : marks, contacts),
    historyCheck(rows, marks),
    bodyCheck(dump.events, marks),
    stallCheck(rows, anomalies),
    countCheck('late-compiles', 'No pipeline compiled in play', lateCompiles),
    countCheck('page-errors', 'No page error', pageErrors?.length, { first: pageErrors?.slice(0, 5) }),
  ]
  if (dump.droppedRows > 0 || dump.droppedEvents > 0) {
    checks.push(check('recording', 'The whole session was recorded', 'not-measured', { why: `${dump.droppedRows} rows and ${dump.droppedEvents} body events did not fit` }))
  }
  const verdict = checks.some((c) => c.status === 'fail') ? 'FAIL' : checks.some((c) => c.status === 'not-measured') ? 'INCOMPLETE' : 'PASS'
  return { verdict, checks, numbers: numbers(rows), notRecorded: dump.notRecorded }
}

export const exitCodeOf = (verdict) => (verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 3)

// First draws left on non-iPhone runs of 37571574b (#1658). Delete each exact label as its warmup lands.
// Never exempt a prefix: a new variant of a known pipeline is a new pipeline.
const remainingColdDraws = new Set([
  'hw-ui-bake-opaque-Panel', 'hw-ui-cover-blend', 'hw-ui-occlude', 'hw-ui-down', 'hw-ui-opaque-Panel',
  'ground-trails-clear-pipe', 'ground-trails-stamp-max', 'ground-trails-decay-purge',
  'crumbs-compute', 'crumbs-indirect', 'crumbs-indirect-vel',
  'street-halo', 'street-bolt', 'street-spark', 'street-halo-vel', 'street-bolt-vel', 'street-spark-vel',
  'avbd-predict', 'avbd-bp-clear', 'avbd-bp-insert', 'avbd-neighbors', 'avbd-solve', 'avbd-finalize',
  'avbd-rubble-draw', 'avbd-rubble-draw-vel', 'paged-predict-blast', 'paged-predict-cascade', 'paged-predict-commit',
  'dynamic-sbv-cull-pass1', 'dynamic-sbv-cull-pass2', 'dynamic-sbv-bin-tiles', 'dynamic-sbv-trace-rg11b10ufloat:1',
  'billows-solid', 'billows-solid-vel-react', 'billows-small', 'husk-cull-pipe', 'husk-finalize-pipe',
  'march night cluster (rg11b10ufloat)', 'march night gtao cluster split-refl (rg11b10ufloat)', 'march-shade #2',
  'march-vis far', 'march-refl-trace night', 'march-env-probe', 'march-env-probe night',
  'hero-shadow-solid', 'hero-shadow-carved', 'env-probe-prefilter', 'combat-tools', 'combat-tools-react',
  'storefront-signs', 'storefront-signs-vel', 'flame-tongues-solid', 'lights-cluster-bounds', 'lights-cluster-cull',
  'char-shadow-caster',
])

/** Both slices take the whole recorder report, including the time from dismissal to the motion probe's reset. */
export function withColdDraws(result, report) {
  const meta = report?.meta, gaps = meta?.coldDrawGaps ?? []
  const draws = gaps.filter((g) => !g.behindLoader)
  const dismissed = meta?.loaderDismissedAtMs
  let missing = dismissed === null || (!meta?.coldDrawGaps && !(finite(dismissed) && Array.isArray(report?.events)))
  // The two recorder rings age out independently. A gap carries the precise boot flag. Its matching event
  // uses a second clock read, rounded to ms. An event alone has no measured gap.
  for (const e of report?.events ?? []) {
    if (e.kind !== 'cold_draw' || e.data?.behindLoader) continue
    const pipeline = e.data?.pipeline ?? (finite(e.data?.n) ? `march-shade #${e.data.n}` : 'unknown')
    if (gaps.some((g) => g.pipeline === pipeline && Math.abs(g.t - e.t) <= 1)) continue
    // Without its gap, a rounded event straddling dismissal cannot be assigned to either phase.
    if (!finite(dismissed, e.t) || Math.abs(e.t - dismissed) <= 0.5) { missing = true; continue }
    if (e.t > dismissed) draws.push({ t: e.t, pipeline, maxGapMs: null })
  }
  const iphone = /iPhone/i.test(meta?.env?.ua)
  const unexpected = draws.filter((g) => iphone || !remainingColdDraws.has(g.pipeline))
  if (report?.summary?.coldDraws > draws.length) missing = true
  const status = unexpected.length ? 'fail' : missing ? 'not-measured' : 'pass'
  const cold = check('cold-draws', 'No new pipeline first drawn after the loader closes', status, {
    count: draws.length, unexpected, ...(missing && { why: 'missing or incomplete first-draw recording' }),
  })
  const verdict = status === 'fail' || result.verdict === 'FAIL' ? 'FAIL' : missing ? 'INCOMPLETE' : result.verdict
  return { ...result, checks: [...result.checks, cold], verdict }
}

/** The triage summary a person reads first. */
export function markdown(result, meta = {}) {
  const lines = [`# Action Slice 1: ${result.verdict}`, '']
  for (const [k, v] of Object.entries(meta)) lines.push(`- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
  lines.push('', '| Check | Result |', '| --- | --- |')
  // A check that leaves slow-motion frames to `sim-rate` says how many, so that its pass hides none of them.
  const skipped = (c) => (c.leftForSimRate === undefined ? '' : ` (${c.leftForSimRate} frames skipped below the sim-rate bar)`)
  for (const c of result.checks) lines.push(`| ${c.title} | ${c.status === 'pass' ? 'pass' : c.status === 'fail' ? '**FAIL**' : `not measured: ${c.why}`}${skipped(c)} |`)
  for (const c of result.checks.filter((x) => x.status === 'fail')) {
    const { id, title, status, ...detail } = c
    lines.push('', `## ${title} (\`${id}\`)`, '', '```json', JSON.stringify(detail, null, 1), '```')
  }
  const rate = result.checks.find((c) => c.id === 'sim-rate')
  // (A failed `sim-rate` has them in its detail above.)
  if (rate?.slowest?.length && rate.status !== 'fail') lines.push('', `## Slowest mover answers (${rate.slowAnswers} slow)`, '', '```json', JSON.stringify(rate.slowest, null, 1), '```')
  lines.push('', '## Numbers', '', '```json', JSON.stringify(result.numbers, null, 1), '```', '')
  if (result.notRecorded.length) lines.push(`Not recorded: ${result.notRecorded.join(', ')}.`, '')
  return lines.join('\n')
}
