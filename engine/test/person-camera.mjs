// The eye behind someone on foot comes in for a wall, a doorway, a shelf or a post without a jump, and is never in one (#1924).
// One thin ray said how far back it could be and it went there in a frame: standing in a shop and turning slowly, the ray left
// the open door for the wall beside it and the eye came 2.49 m in 50 ms, then hopped 0.2 to 0.3 m a frame from cell to cell.
// What is measured is what `playtest-slice2.mjs` measures of a live run: how far the eye is from where its last speed put it.
//
//   node engine/test/person-camera.mjs
const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stub(), querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
// (One for all, so that a check can ride as on a touch screen: `person.ts` asks once and keeps the answer.)
const touch = { matches: false, addEventListener() {}, removeEventListener() {} }
globalThis.matchMedia ??= () => touch
const { clearWay, footEye, standsBy } = await import('../page/eye.ts')
const { rows } = await import('../page/edits.ts')
const { stepSpring } = await import('../page/spring.ts')
const { BODY, ON_FOOT, person } = await import('../page/person.ts')
const { createToldScratch, read } = await import('../page/told.ts')
const { numbers } = await import('../page/living.ts')
const { readFileSync } = await import('node:fs')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const ID = 7, STEP = 1 / 120, COM = [2, 8, 1], FEET = COM[1] + 3.1, EYES = 16.5, FLOOR = 180
const hud = { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }
/** The most the eye may be from where its last speed put it (m): the playtest's own bound (`BOUNDS.jerkM`). */
const JERK = 0.08
const PI = Math.PI, smooth = (a, b, t) => { const u = Math.max(0, Math.min(1, (t - a) / (b - a))); return u * u * u * (u * (u * 6 - 15) + 10) }

/** Someone at `at(t)` (cells, feet on FLOOR and `at(t)[2]` over it) looking `yaw(t)` and `pitch(t)`, through frames of `dts`, in a world of `kind`.
 *  Over FLOOR their feet are on nothing, unless `grounded`: always, or when it says so. */
const play = ({ dts, at, yaw, pitch = () => -0.1, seconds, kind, set = () => {}, held = () => false, grounded = false, draw }) => {
  const asks = [], p0 = at(0), from = []
  const pose = { x: p0[0] / 10, y: (FLOOR + EYES) / 10, z: p0[1] / 10, yaw: yaw(0), pitch: pitch(0) }
  let turnBy = [0, 0]
  const me = person({ send: (a) => asks.push(a), wake() {}, own: true, kind, input: { held, turn: () => turnBy, stick: [0, 0], push: () => () => {} }, hud, pose, folk: { from, draw() {}, drop() {} }, seed: 1, onFoot() {} })
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id: ID, com: COM })
  me.heard({ figure: ID, bodies: 1 }, made)
  const body = (t) => { const p = at(t); return [p[0], FLOOR + FEET + (p[2] ?? 0), p[1]] }
  const word = (p) => { const w = Uint32Array.of(5, 8, ID, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(w.buffer); f.set(p, 3); f[9] = 1; return w }
  // (Its way and speed at the solver's time, as the core tells them. Set down elsewhere, that is no speed.)
  const going = (t) => { const a = at(Math.max(0, t - STEP / 2)), b = at(t), v = [b[0] - a[0], b[1] - a[1]].map((d) => d / (STEP / 2)), n = Math.hypot(...v), turn = -Math.atan2(v[1], v[0]) / 2; return n > 1e-3 && n < 200 ? { speed: n, rot: [0, Math.sin(turn), 0, Math.cos(turn)] } : { speed: 0, rot: [0, 0, 0, 1] } }
  const solid = (x, y, z) => { const k = kind(Math.floor(x), Math.floor(y), Math.floor(z)) & 15; return k !== 0 && k !== 5 && k !== 13 }
  const rows = []
  let t = 0, solver = 0, owed = 0, hidden = 0, longest = 0, asked = 0
  for (let i = 0; t < seconds; i++) {
    const dt = dts[i % dts.length]
    // (An answer is to what the frame before asked for.)
    owed += asked
    let steps = 0
    while (owed >= STEP - 1e-9) { owed -= STEP; solver += STEP; steps++ }
    const { told } = createToldScratch()
    const { speed, rot } = going(solver)
    told.moves.push({ id: ID, pos: body(solver), rot })
    told.live.push({ id: ID, speed, feet: !(typeof grounded === 'function' ? grounded(solver) : grounded) && (at(solver)[2] ?? 0) > 0 ? 0 : 1, touches: 0, go: 1, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
    me.heard({ step: true, steps, simDt: asked, poseHorizon: 0.1, bodies: 1, drawMoves: word(body(solver - STEP + owed)) }, told)
    t += dt
    turnBy = [yaw(t) - pose.yaw, pitch(t) - pose.pitch]
    set(me, t)
    me.frame(dt)
    // (With the eye within 9 cells the renderer decides by the pose, and kits/test/person-camera-course.ts checks that. Here nobody is drawn then, which is the stricter for the eye.)
    draw?.(me, from.flatMap((submit) => submit({}, t)).filter((p) => !p.nearEye || !(p.nearEye.hidden = p.nearEye.close)))
    asked = dt
    const eye = [pose.x * 10, pose.y * 10, pose.z * 10], f = me.figure.at, head = [f[0], f[1] + EYES, f[2]]
    const off = eye.map((v, a) => v - head[a]), far = Math.hypot(...off)
    let wall = 0
    for (let s = 0; s < far; s += 0.25) if (solid(...head.map((v, a) => v + off[a] * s / far))) wall += 0.25
    hidden = wall > 0 ? hidden + dt : 0
    longest = Math.max(longest, hidden)
    rows.push({ t, dt, yaw: pose.yaw, pitch: pose.pitch, own: body(t - STEP), head, eye, far, in: solid(...eye), wall })
  }
  let worst = 0, when = 0, jerks = 0
  for (let i = 2; i < rows.length; i++) {
    if (rows[i].t < 0.3) continue
    const k = rows[i].dt / rows[i - 1].dt, j = Math.hypot(...[0, 1, 2].map((a) => rows[i].eye[a] - rows[i - 1].eye[a] - (rows[i - 1].eye[a] - rows[i - 2].eye[a]) * k)) / 10
    if (j > JERK) jerks++
    if (j > worst) { worst = j; when = rows[i].t }
  }
  return { rows, worst, when, jerks, inside: rows.filter((r) => r.in).length, longest, near: Math.min(...rows.map((r) => r.far)), most: Math.max(...rows.map((r) => r.far)), last: rows.at(-1).far }
}

const box = (x0, x1, y0, y1, z0, z1) => (x, y, z) => x >= x0 && x < x1 && y >= y0 && y < y1 && z >= z0 && z < z1
const world = (...boxes) => (x, y, z) => (y < FLOOR || boxes.some((b) => b(x, y, z)) ? 7 : 0)
const F = FLOOR
/** A shop as the walked one was: its front 3 cells thick with a doorway 1.4 m wide and 2.4 m high, 7 by 8 m inside, shelves and a counter, an awning over the pavement. */
const SHOP = [
  box(960, 993, F, F + 60, 1000, 1003), box(1007, 1040, F, F + 60, 1000, 1003), box(993, 1007, F + 24, F + 60, 1000, 1003),
  box(960, 963, F, F + 60, 1000, 1085), box(1037, 1040, F, F + 60, 1000, 1085), box(960, 1040, F, F + 60, 1082, 1085), box(960, 1040, F + 30, F + 33, 1000, 1085),
  // Shelves down both sides, uneven at the front as their goods are, and a counter.
  (x, y, z) => x >= 963 && x < 968 + ((z * 7 + y * 3) % 3) && z >= 1015 && z < 1070 && y < F + 20,
  (x, y, z) => x < 1037 && x >= 1031 - ((z * 5 + y) % 3) && z >= 1012 && z < 1060 && y < F + 19,
  box(985, 1015, F, F + 10, 1066, 1072),
  box(985, 1015, F + 25, F + 27, 990, 1000),
]
const shop = world(...SHOP)
const FRAMES = [['33 ms', [1 / 30]], ['17 ms', [1 / 60]], ['33 and 50 ms', [1 / 30, 1 / 30, 1 / 20]], ['17, 33, 50 and 67 ms', [1 / 60, 1 / 30, 1 / 20, 1 / 60, 1 / 30, 1 / 15]], ['4 ms', [1 / 240]], ['50 ms', [1 / 20]], ['16, 67, 16 and 50 ms', [0.016, 0.067, 0.016, 0.05]]]
const say = (r) => `${r.worst.toFixed(3)} m at ${r.when.toFixed(2)} s, ${r.jerks} over ${JERK} m, from ${(r.near / 10).toFixed(2)} to ${(r.most / 10).toFixed(2)} m back, ${r.inside} frames in a wall, ${r.longest.toFixed(2)} s behind one`
const smoothly = (what, r, { hidden = 0 } = {}) => check(r.worst <= JERK && r.inside === 0 && r.longest <= hidden, `${what}: ${say(r)}`)

// Sprint backwards up an open 15.5% grade (#3055). A cached ray down to the road pulled the eye through
// the 9-cell hide distance. Check the actual figure submission and keep beyond the 32-cell knee crop.
for (const hz of [30, 60, 120]) {
  const yaw = 1.36, dx = Math.sin(yaw), dz = -Math.cos(yaw), grade = 0.155
  const kind = (x, y, z) => y < Math.round(F - grade * (x * dx + z * dz)) ? 6 : 0
  // Settle for a second, then accelerate to 67 cells/s over 0.6 s.
  const at = (t) => {
    const s = Math.max(0, t - 1), d = 67 * (s < 0.6 ? s * s / 1.2 : s - 0.3)
    return [-dx * d, -dz * d, grade * d]
  }
  let running = false, missing = 0, nearest = Infinity
  const r = play({
    dts: [1 / hz], at, yaw: () => yaw, seconds: 3, kind, grounded: true,
    held: (key) => running && (key === 'ShiftLeft' || key === 'KeyS'),
    set(me, t) { me.weapon = { shoulder: true }; running = t >= 1 },
    draw(me, figures) {
      if (me.view !== 'behind' || !me.visible || figures.length !== 1) missing++
      nearest = Math.min(nearest, me.back)
    },
  })
  // The full desktop sprint offset, with the weapon carried at the shoulder.
  const stands = standsBy(kind), back = 53 * Math.cos(0.1), full = [-dx * back - dz * 9, 2 + 53 * Math.sin(0.1), -dz * back + dx * 9]
  check(r.rows.every(({ head }) => clearWay(stands, head, full) === 1), `uphill at ${hz} Hz: full sprint offset is clear`)
  check(!missing && nearest > 32, `uphill at ${hz} Hz: ${missing} missing figures, nearest eye ${nearest.toFixed(2)} cells back`)
  smoothly(`uphill at ${hz} Hz`, r)
}
/** Where a body is whose motor asks for `speed` (cells a second) from each time of `legs` on, gaining and losing at `by`. */
const motor = (legs, by) => {
  const h = 1 / 600, way = [0]
  for (let i = 0, v = 0; i < 2400; i++) {
    const aim = legs.findLast(([t]) => i * h >= t)?.[1] ?? 0
    v += Math.max(-by * h, Math.min(by * h, aim - v))
    way.push(way[i] + v * h)
  }
  return (t) => { const u = Math.max(0, Math.min(2399, t * 600)), i = Math.floor(u); return way[i] + (way[i + 1] - way[i]) * (u - i) }
}
const GO_BACK = motor([[0.3, 70], [1.3, -70]], 400), GO_OFF = motor([[0.5, 70]], 300)
// Sprint away and straight back at the eye, the view left alone (#3165). Through a hole the size of a doorway the way back was clear all along, and at 30 Hz
// the eye was 4.6 cells from the head with nobody drawn for 0.57 s: it kept to what a way beside it had said of a wall long gone by.
// `whole`: the feet are in the picture too, where there is room for that (32 cells). Through the hole at 30 Hz the eye still comes within 14 cells, and the
// hips are below the picture for 9 frames (25 before).
const inPicture = ({ eye, yaw, pitch, head }, high) => {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), c = Math.cos(yaw), s = Math.sin(yaw), tall = Math.tan(29 * PI / 180)
  const d = [head[0] - eye[0], head[1] - EYES + high - eye[1], head[2] - eye[2]], on = (a) => a[0] * d[0] + a[1] * d[1] + a[2] * d[2], deep = on([s * cp, sp, -c * cp])
  return deep > 1 && Math.abs(on([c, 0, s])) < deep * tall * 16 / 9 && Math.abs(on([-s * sp, cp, c * sp])) < deep * tall
}
const THERE_AND_BACK = motor([[1, 70], [2, -70], [3.1, 0]], 300)
const HOLE = [box(900, 993, F, F + 60, 1040, 1043), box(1007, 1100, F, F + 60, 1040, 1043), box(993, 1007, F + 24, F + 60, 1040, 1043)]
for (const [where, boxes, whole] of [['in the open', [], true], ['through a doorway-sized hole', HOLE, false]]) for (const hz of [30, 60, 120]) {
  let undrawn = 0
  const r = play({ dts: [1 / hz], at: (t) => [1000, 1000 + THERE_AND_BACK(t)], yaw: () => PI, seconds: 3.9, kind: world(...boxes), grounded: true, set(me) { me.weapon = { shoulder: true } }, draw(me, figures) { if (!me.visible || figures.length !== 1) undrawn++ } })
  const out = (high) => r.rows.filter((row) => !inPicture(row, high)).length, head = out(18), hips = out(9), feet = out(0)
  check(!undrawn && !head && hips <= (!whole && hz === 30 ? 9 : 0) && (!whole || !feet), `back at the eye ${where} at ${hz} Hz: ${undrawn} frames undrawn, out of the picture head ${head}, hips ${hips}, feet ${feet}, nearest ${r.near.toFixed(1)} cells`)
  smoothly(`back at the eye ${where} at ${hz} Hz`, r)
}
// What a first try at #3165 made worse: it did not look ahead at a wall behind somebody who backs or runs at the eye, or stopped short of them. Nothing here
// may get worse than it was before that: so many frames with nobody drawn, so many with something between the eye and the head, and the longest way the
// eye goes in a frame (m, and 1 cm). They are what was measured then, not what is good.
// (Backing into a wall aslant needs the core's own world: `kits/test/person-camera-course.ts`.)
const noWorse = (what, { undrawn, behind, step }, most) => check(undrawn <= most[0] && behind <= most[1] && step <= most[2] + 0.01, `no worse than it was, ${what}: ${undrawn} frames undrawn (${most[0]}), ${behind} behind something (${most[1]}), ${step.toFixed(3)} m in a frame (${most[2]})`)
const stepOf = (eyes) => Math.max(...eyes.slice(1).map((e, i) => Math.hypot(...e.map((v, a) => v - eyes[i][a])) / 10))
const shutting = motor([[0.2, -45], [2.4, 0]], 300), gun = (me) => { me.weapon = { shoulder: true } }
let shuts = 0
for (const [what, most, o] of [
  // Away and back through the hole from nearer to it, looking further down, in uneven frames: main draws them all along.
  ['away and back through a hole, 16, 67, 16 and 50 ms', [0, 0, 0.946], { dts: [0.016, 0.067, 0.016, 0.05], at: (t) => [1000, 1020 + THERE_AND_BACK(t)], pitch: () => -0.3, seconds: 3.9, kind: world(...HOLE), set: gun }],
  ['away and back through a hole, 25, 40, 35 and 30 ms', [0, 0, 0.551], { dts: [0.025, 0.04, 0.035, 0.03], at: (t) => [1000, 1020 + THERE_AND_BACK(t)], pitch: () => -0.3, seconds: 3.9, kind: world(...HOLE), set: gun }],
  // A walk back past the end of a wall aslant: main draws them all along.
  ['walking past a wall aslant, 60 Hz', [0, 0, 0.081], { dts: [1 / 60], at: (t) => [1000, 1100 - 14.4 * t], yaw: () => PI - 0.25, seconds: 8.75, kind: world((x, y, z) => x < 995 && z - x < 6 && z - x > 2) }],
  // Backing at a gap that closes behind the eye, a wall past it: on main nothing comes between.
  ...[[30, [0, 0, 0.158]], [60, [0, 0, 0.076]]].map(([hz, most]) => [`backing at a gap that closes, ${hz} Hz`, most, { dts: [1 / hz], at: (t) => [1000, 1105 + shutting(t)], seconds: 3.9, set: (me, t) => { shuts = t },
    kind: world(box(930, 1070, F, F + 60, 970, 973), (x, y, z) => z >= 990 && z < 993 && x < 990 + Math.min(20, Math.floor(20 * Math.max(0, shuts - 2.3)))) }]),
]) {
  let undrawn = 0
  shuts = 0
  const r = play({ yaw: () => PI, grounded: true, ...o, draw(me, figures) { if (!me.visible || figures.length !== 1) undrawn++ } })
  noWorse(what, { undrawn, behind: r.rows.filter((row) => row.wall > 0 || row.in).length, step: stepOf(r.rows.filter((row) => row.t > 0.3).map((row) => row.eye)) }, most)
}
// Sprinting backwards from under an awning 2.2 m up (#3165). The nearest ways had all the looks of every frame, so one further round was never looked along
// again: long after the awning the eye was still kept in by what it had said. At 30 Hz it was 0.4 cells from the head, with nobody drawn (101 frames of 121), for as long as the
// sprint went on. In the uneven frames it came out again, and a first try at #3165 kept it at 17 cells there: no worse than that was before, and out at the end.
for (const [what, dts, most] of [['30 Hz', [1 / 30], null], ['17, 67, 17 and 50 ms', [1 / 60, 1 / 15, 1 / 60, 1 / 20], [16, 0, 0.816]]]) {
  let undrawn = 0, back = 0
  const r = play({ grounded: true, dts, at: (t) => [1000, 1132 - 70 * t], yaw: () => PI, pitch: () => -0.4, seconds: 4.05, kind: world(box(980, 1030, F + 22, F + 25, 1050, 1070)), held: (k) => k === 'KeyS' || k === 'ShiftLeft', draw(me, figures) { back = me.back; if (!me.visible || figures.length !== 1) undrawn++ } })
  if (most) noWorse(`backing from under an awning, ${what}`, { undrawn, behind: r.rows.filter((row) => row.wall > 0 || row.in).length, step: stepOf(r.rows.filter((row) => row.t > 0.3).map((row) => row.eye)) }, most)
  check(back > 50 && undrawn <= 32, `backing from under an awning, ${what}: the eye is ${back.toFixed(1)} cells back three seconds after it (54 is its place), ${undrawn} frames undrawn (32)`)
}
// A wall climb swings the body back 6 cells for about a tenth of a second and on again (#3096). The eye looked ahead along that, came in onto the
// runner, and nobody was drawn. person.ts says when a climbing recording has the body, and then nothing is looked ahead along. `climb` is
// `footEye` on its own, the head going where such a climb takes it and the eye behind it (yaw PI on the desk's camera).
const BACK = [-6, 2 + 46 * Math.sin(0.1), -46 * Math.cos(0.1)]
const climb = ({ dts, z, up = () => 0, kind, seconds, climbing, sight, from = 0.3 }) => {
  const stands = standsBy(kind), eye = footEye(stands), far = Math.hypot(...BACK), rows = []
  for (let i = 0, t = 0; t < seconds; i++) {
    const dt = dts[i % dts.length]
    t += dt
    const head = [1000, FLOOR + EYES + up(t), z(t)], room = eye.room(head, BACK, dt, sight?.(t), climbing(t)), at = head.map((v, a) => v + BACK[a] * room)
    at[0] -= BACK[2] / Math.hypot(BACK[0], BACK[2]) * eye.aside
    at[2] += BACK[0] / Math.hypot(BACK[0], BACK[2]) * eye.aside
    rows.push({ t, dt, head, eye: at, back: far * room, clear: far * clearWay(stands, head, BACK), in: stands(...at) })
  }
  let jerk = 0
  for (let i = 2; i < rows.length; i++) {
    const k = rows[i].dt / rows[i - 1].dt
    if (rows[i].t > from) jerk = Math.max(jerk, Math.hypot(...[0, 1, 2].map((a) => rows[i].eye[a] - rows[i - 1].eye[a] - (rows[i - 1].eye[a] - rows[i - 2].eye[a]) * k)) / 10)
  }
  return { rows, jerk, missing: rows.filter((r) => r.back < 9).length, near: Math.min(...rows.map((r) => r.back)), past: Math.max(...rows.filter((r) => r.t > from).map((r) => r.back - r.clear)), inside: rows.filter((r) => r.in).length }
}
// Between the ledge it came off and the wall it goes up: from a stand, and after a run off the ledge and a stop of half a second or a second. `most` is just over
// the worst jump of the eye (m). Not looking ahead, it starts in later than it would: at 30 Hz and on a long frame that is over `JERK`.
const LEDGE = world(box(900, 1100, F, F + 40, 800, 990), box(900, 1100, F, F + 60, 1018, 1030))
for (const [after, ran, pause] of [['from a stand', 0, 0], ['after a run off a ledge and half a second still', 60, 0.5], ['after a run off a ledge and a second still', 60, 1]]) for (const [name, dts, most] of [['30 Hz', [1 / 30], 0.21], ['60 Hz', [1 / 60], 0.1], ['120 Hz', [1 / 120], JERK], ['uneven frames', FRAMES.at(-1)[1], 0.41]]) {
  const start = ran ? 1.2 + pause : 1, up = (t) => (ran ? 40 * (1 - smooth(0.85, 1.2, t)) : 0), z = (t) => 1014 - ran * Math.max(0, 1.2 - t) - 6 * smooth(start, start + 0.15, t) + 4 * smooth(start + 0.25, start + 0.6, t)
  const r = climb({ dts, z, up, kind: LEDGE, seconds: start + 1.2, climbing: (t) => t >= start, from: start - 0.1 })
  check(!r.missing && r.near > 9 && r.past < 3 && r.jerk < most && !r.inside, `climb ${after}, ${name}: ${r.missing} frames undrawn, nearest ${r.near.toFixed(1)} cells, ${r.past.toFixed(1)} past what is clear, jerk ${r.jerk.toFixed(3)} m, ${r.inside} in a wall`)
}
// A wall built behind someone backing towards it hides them for a quarter of a second, as the climb's swing begins. That cut goes no further in
// than the clear way back needs: cut to where the eye would yet come in for, it was on the runner.
for (const hz of [30, 60, 120]) {
  const BUILT = 1.5, z = (t) => 1100 - 14.4 * Math.max(0, Math.min(t, 2.1) - 0.5) - 6 * smooth(1.65, 1.8, t) + 4 * smooth(1.9, 2.25, t)
  const slab = Math.floor(z(BUILT)) - 34
  let built = false
  const kind = (x, y, at) => world(built ? box(900, 1100, F, F + 60, slab, slab + 3) : () => false)(x, y, at)
  const r = climb({ dts: [1 / hz], z, kind, seconds: 2.6, climbing: (t) => { built = t >= BUILT; return t >= 1.65 } })
  const cuts = r.rows.filter((row, i) => i && row.t > BUILT && r.rows[i - 1].back - row.back > 5)
  check(cuts.length === 1 && cuts.every((c) => Math.abs(c.back - c.clear) < 1) && !r.missing && !r.inside, `climbing, hidden by a wall built behind, ${hz} Hz: cut to ${cuts.map((c) => `${c.back.toFixed(1)} of ${c.clear.toFixed(1)} clear`).join(', ') || 'none'}, ${r.missing} frames undrawn`)
}
// Aiming past a post as a climb begins, and a wall goes up behind: the cut that puts the eye this side of the wall still comes in past the post,
// where the aim has had it (`sees`, `keptAt`), not only as far as the way back is clear.
{
  const look = [0, -Math.sin(0.1), Math.cos(0.1)], post = box(989, 993, F, F + 40, 982, 986)
  let built = false
  const kind = (x, y, z) => world(post, built ? box(900, 1100, F, F + 60, 972, 975) : () => false)(x, y, z)
  const r = climb({ dts: [1 / 60], z: () => 1000, kind, seconds: 2, climbing: (t) => { built = t >= 1; return t >= 0.9 }, sight: (t) => (t >= 1.18 ? look : undefined) })
  const cut = r.rows.find((row, i) => i && r.rows[i - 1].back - row.back > 5)
  check(cut && cut.back < cut.clear - 8 && !r.missing && !r.inside, `climbing and aiming, hidden by a wall built behind: cut to ${cut?.back.toFixed(1)} cells with ${cut?.clear.toFixed(1)} clear, ${r.missing} frames undrawn`)
}
// And while nothing is climbing, the eye looks ahead at whatever speed the head has: a cap on that speed made each of these jump further. The
// bounds are just over what it does (jerk in m, and frames with nobody drawn, indoors at full speed).
for (const [what, most, unseen, run] of [
  ['turning back into a doorway', 1.61, 0, { dts: [1 / 30], yaw: () => PI, pitch: () => -0.3, at: (t) => [1000, 1005 + GO_BACK(t)], kind: shop, seconds: 2.8 }],
  ['turning back into a doorway', 0.23, 15, { dts: [1 / 60], yaw: () => PI, pitch: () => -0.3, at: (t) => [1000, 1005 + GO_BACK(t)], kind: shop, seconds: 2.8 }],
  ['setting off from rest at a doorway', 0.39, 16, { dts: [1 / 60], yaw: () => PI, pitch: () => -0.3, at: (t) => [1000, 985 + GO_OFF(t)], kind: shop, seconds: 2.5 }],
]) {
  let undrawn = 0
  const r = play({ ...run, grounded: true, draw(me, figures) { if (!me.visible || figures.length !== 1) undrawn++ } })
  check(r.worst < most && undrawn <= unseen && r.most < 48 && !r.inside, `${what}, ${Math.round(1 / run.dts[0])} Hz: jerk ${r.worst.toFixed(3)} m (under ${most}), ${undrawn} undrawn, ${(r.near / 10).toFixed(2)} to ${(r.most / 10).toFixed(2)} m back, ${r.inside} in a wall`)
}
// Running off a roof into the gap before the next one (#3096). Looking ahead along the ground only, the eye met the edge of the roof once it was between them: the
// runner and the next ledge were hidden for a quarter of a second, and then the eye was put in front of the edge in one frame. Now it looks along the fall. Someone
// sprints the way `turn` says (70 cells a second), goes up from `from` onto the edge of the roof, leaves it at z = 1000, comes against the wall of the next one after `gap`
// and falls `deep` as the core has it.
const offRoof = ({ hz, kind, gap, deep = 30, turn = 0, looks = () => turn, stop = gap, aside = () => 0, from = 50, up = 0, seconds = 2.8 }) => {
  const LEFT = 1.2, lands = LEFT + Math.sqrt(2 * deep / 98), gone = (t) => Math.min(stop, 70 * (t - LEFT))
  const at = (t) => [1000 + gone(t) * Math.sin(turn) + aside(t - LEFT), 1000 - gone(t) * Math.cos(turn), t < LEFT ? from + (60 - from) * smooth(LEFT - 0.4, LEFT - 0.1, t) : Math.max(60 - deep, 60 - 49 * (t - LEFT) ** 2)]
  const solid = (x, y, z) => kind(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0
  const meets = (a, b, stop) => { const d = b.map((v, i) => v - a[i]), l = Math.hypot(...d); for (let s = 0.5; s < l - stop; s += 0.25) if (solid(...a.map((v, i) => v + d[i] * s / l))) return true; return false }
  let missing = 0
  const r = play({ dts: [1 / hz], at, yaw: looks, pitch: () => up, seconds, kind, grounded: (t) => t < LEFT || t >= lands, draw(me, figures) { if (!me.visible || figures.length !== 1) missing++ } })
  const rows = r.rows.filter((row) => row.t > 1), step = Math.max(...rows.slice(1).map((row, i) => Math.hypot(...row.eye.map((v, a) => v - rows[i].eye[a]))))
  // (The edge of the next roof, which is what is jumped for: in the picture, 70 degrees high, and nothing before it.)
  const lip = [1000, F + 64.5, 995.5 - gap]
  const seen = ({ eye, pitch }) => { const d = lip.map((v, a) => v - eye[a]), up = Math.atan2(d[1], Math.hypot(d[0], d[2])) - pitch; return Math.abs(up) < 0.61 && !meets(eye, lip, 2) }
  const through = rows.slice(1).filter((row, i) => meets(rows[i].eye, row.eye, 0)).length
  return { ...r, rows, step, missing, through, lost: rows.filter((row) => meets(row.eye, row.head, 1.5) && meets(row.eye, row.head.map((v, a) => v - (a === 1 ? 7 : 0)), 1.5)).length, ledge: rows.filter((row) => row.t < lands && !seen(row)).length }
}
const ROOF = [box(900, 1100, F, F + 50, 1000, 1200), box(900, 1100, F, F + 60, 1000, 1004)]
for (const gap of [20, 28, 36]) for (const [hz, most] of [[30, 6], [60, 4], [120, 3]]) {
  const r = offRoof({ hz, gap, kind: world(...ROOF, box(900, 1100, F, F + 64, 800, 996 - gap), box(900, 1100, F, F + 30, 960, 1000)) })
  check(!r.lost && !r.missing && !r.ledge && r.step < most && !r.inside, `off a roof, the next one ${gap / 10} m on, ${hz} Hz: behind the roof ${r.lost} frames, undrawn ${r.missing}, the next ledge out of sight ${r.ledge}, most in a frame ${r.step.toFixed(1)} cells (under ${most}), nearest ${r.near.toFixed(1)}`)
}
// Down a gap of 1.2 or 1.6 m the eye has to come right up, as the runner lands there. Not as near as that, it was behind the edge for 0.15 s and then jumped. (The next
// ledge, straight above them, is out of sight for a moment all the same.)
for (const gap of [12, 16]) for (const hz of [30, 60, 120]) {
  const r = offRoof({ hz, gap, kind: world(...ROOF, box(900, 1100, F, F + 64, 800, 996 - gap), box(900, 1100, F, F + 30, 960, 1000)) })
  check(!r.lost && !r.missing && r.step < 5 && !r.inside, `off a roof into a gap of ${gap / 10} m, ${hz} Hz: behind the roof ${r.lost} frames, undrawn ${r.missing}, most in a frame ${r.step.toFixed(1)} cells (under 5), nearest ${r.near.toFixed(1)}`)
}
// Turning slowly as they run off and then holding still, as one does to line up a grab: with the look-ahead held back until the turn was over, it came too late, and the roof hid them for longer than without it.
for (const view of ['desktop', 'touch']) for (const hz of [30, 60, 120]) {
  touch.matches = view === 'touch'
  const r = offRoof({ hz, gap: 28, looks: (t) => 0.3225 * Math.min(0.617, Math.max(0, t - 1.2)), kind: world(...ROOF, box(900, 1100, F, F + 64, 800, 968), box(900, 1100, F, F + 30, 960, 1000)) })
  touch.matches = false
  check(!r.lost && !r.missing && !r.inside, `off a roof, turning slowly on the way, ${view} view, ${hz} Hz: behind the roof ${r.lost} frames, undrawn ${r.missing}, most in a frame ${r.step.toFixed(1)} cells, nearest ${r.near.toFixed(1)}`)
}
// Off at a slant, so that the wall under the roof is met at a glancing angle, the view turning until just before it is between: by the line of sight alone it was seen 5 cells late, and the eye was
// pushed through its edge. (One case a rate. Begun later than in these, it still is: what is left of that is in #3209.)
touch.matches = true
for (const [hz, turn, rate, until, eave] of [[30, -1.2, 1.75, 0.65, 0], [60, -1.3, 1.75, 0.55, 0], [120, -1.1, 1, 0.65, 3]]) {
  const r = offRoof({ hz, gap: 300, deep: 48, from: 60, turn, looks: (t) => turn - rate * Math.max(0, 1.2 + until - Math.max(t, 1.2)), kind: world(box(900, 1100, F, F + 60, 1000, 1200), box(900, 1100, F + 56, F + 60, 1000 - eave, 1000), box(600, 1400, F, F + 12, 600, 1000)) })
  check(!r.through && !r.inside, `off a roof at a slant, turning at ${rate} rad a second until ${until} s in, ${hz} Hz: through the wall in ${r.through} frames, most in a frame ${r.step.toFixed(1)} cells`)
}
touch.matches = false
// What coming in for a fall must not cost. It stops where it was to come to, also as they land: with the speed it had it went on to the head, and nobody was drawn for a second.
for (const hz of [30, 60, 120]) {
  const r = offRoof({ hz, gap: 11, stop: 8, deep: 24, from: 60, seconds: 4, kind: world(box(900, 1100, F, F + 60, 1000, 1200), box(900, 1100, F, F + 66, 700, 989), box(900, 1100, F, F + 36, 980, 1000)) })
  check(r.near > 5 && !r.inside, `landed in a gap of 1.1 m, ${hz} Hz: nearest ${r.near.toFixed(1)}`)
}
// A wall a cell thick that stands aslant beside the gap, and the view turned in the fall: a little, and it is no post to go through; far round, and it goes to this side of it, not to the head.
const ASLANT = world(box(900, 1100, F, F + 60, 1000, 1200), box(900, 1100, F, F + 66, 600, 956), ...Array.from({ length: 42 }, (_, j) => box(1006 + j, 1007 + j, F, F + 90, 996 + j, 999 + j)))
const turnsTo = (to, most = to) => (t) => Math.sign(to) * Math.min(Math.abs(most), Math.abs(to) * Math.min(1, Math.max(0, t - 1.65) * 3.5))
for (const hz of [30, 60, 120]) {
  const fall = { hz, gap: 44, stop: 41, deep: 60, from: 60, kind: ASLANT }
  const little = offRoof({ ...fall, looks: turnsTo(-1.85, -0.16) }), far = offRoof({ ...fall, looks: turnsTo(-2.1), aside: (t) => -40 * Math.max(0, t - 0.5) ** 2 })
  check(!little.through && !little.inside, `a little round in a fall, beside a wall aslant, ${hz} Hz: through it in ${little.through} frames, most in a frame ${little.step.toFixed(1)} cells`)
  check(!far.through && !far.inside && far.step < 18, `far round in a fall, beside a wall aslant, ${hz} Hz: through it in ${far.through} frames, most in a frame ${far.step.toFixed(1)} cells (under 18)`)
}
// Where nothing would come between, a fall changes nothing: off a flat roof onto one 1.4 m lower, along the edge and off it, and running downhill, which is no fall though the body
// goes down and its feet leave the ground for a moment (`hops`). The numbers are what was measured before the eye looked along a fall: the nearest, the mean and the most in a frame (cells).
const asBefore = (what, r, was) => {
  const rows = r.rows.filter((row) => row.t > 1), is = [Math.min(...rows.map((row) => row.far)), rows.reduce((sum, row) => sum + row.far, 0) / rows.length, Math.max(...rows.slice(1).map((row, i) => Math.hypot(...row.eye.map((v, a) => v - rows[i].eye[a]))))]
  check(is.every((v, i) => Math.abs(v - was[i]) < 0.02) && !r.inside, `${what}: as before, nearest ${is[0].toFixed(2)}, mean ${is[1].toFixed(2)}, most in a frame ${is[2].toFixed(2)} cells`)
}
const LOW = world(box(900, 1100, F, F + 60, 1000, 1200), box(700, 1300, F, F + 46, 700, 1000))
for (const [hz, flat, along, step, down, hops] of [[30, [46.42, 46.46, 2.76], [46.42, 46.46, 2.76], [42.68, 44.96, 3.07], [27.63, 27.89, 1.46], [28.22, 28.86, 1.72]], [60, [46.42, 46.46, 1.48], [46.42, 46.46, 1.48], [41.82, 44.55, 1.59], [27.36, 27.42, 0.7], [27.38, 27.63, 0.9]], [120, [43.17, 45.27, 0.86], [30.27, 39.33, 1.18], [38.08, 43.0, 0.93], [27.29, 27.33, 0.35], [27.31, 27.55, 0.47]]]) {
  asBefore(`off a flat roof, ${hz} Hz`, offRoof({ hz, gap: 300, deep: 14, from: 60, kind: LOW }), flat)
  asBefore(`off the side of a roof at a slant, ${hz} Hz`, offRoof({ hz, gap: 300, deep: 14, from: 60, turn: -1.45, kind: LOW }), along)
  // (Looking up, with the eye low: 0.43 s in the air.)
  asBefore(`off a step 0.9 m high, ${hz} Hz`, offRoof({ hz, gap: 300, deep: 9, from: 60, up: 0.15, kind: world(box(900, 1100, F, F + 60, 1000, 1200), box(700, 1300, F, F + 51, 700, 1000)) }), step)
  // (37 cells a second down a slope of 0.5. Off the slope level, a body is 0.38 s in the air before it meets it again.)
  const down0 = (t) => 0.5 * (400 - 37 * t), HOPS = 0.6, AIR = 0.5 * 37 / 49, into = (t) => Math.max(0, t - 0.5) % HOPS
  const hill = { dts: [1 / hz], yaw: () => 0, pitch: () => 0, seconds: 3, kind: (x, y, z) => (y < F + Math.round(0.5 * (z - 600)) ? 7 : 0) }
  asBefore(`running downhill, ${hz} Hz`, play({ ...hill, at: (t) => [1000, 1000 - 37 * t, down0(t)], grounded: true }), down)
  asBefore(`running downhill, leaving the ground for 0.4 s at a time, ${hz} Hz`, play({ ...hill, at: (t) => [1000, 1000 - 37 * t, t > 0.5 && into(t) < AIR ? down0(t - into(t)) - 49 * into(t) ** 2 : down0(t)], grounded: (t) => t <= 0.5 || into(t) >= AIR }), hops)
}
// Aiming, with a post across the aim and a wall built behind: the eye comes in past both, and what is aimed at stays in sight.
{
  let built = false, across = 0
  const post = box(989, 996, F, F + 40, 988, 992), wall = box(900, 1100, F, F + 60, 980, 983)
  const kind = (x, y, z) => world(post, built ? wall : () => false)(x, y, z)
  const r = play({ dts: [1 / 60], at: () => [1000, 1000], yaw: () => PI, seconds: 2, kind, grounded: true, set(me, t) { built = t >= 1; me.weapon = { shoulder: true, ads: t >= 1.18 } } })
  for (const { t, yaw, pitch, head, eye } of r.rows) {
    if (t < 1.25) continue
    const look = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
    const reach = look.reduce((n, v, a) => n + v * (head[a] - eye[a]), 0)
    for (let d = 0; d < reach; d += 0.25) if (kind(...eye.map((v, a) => Math.floor(v + look[a] * d)))) { across++; break }
  }
  check(!across && !r.inside, `aiming past a post as a wall goes up behind: ${across} frames with it across the aim, ${r.inside} in a wall`)
}
for (const view of ['wall', 'head', 'scoped']) {
  const kind = view === 'wall' ? world((_x, _y, z) => z >= 7) : world()
  let hidden = true
  const r = play({
    dts: [1 / 60], at: () => [0, 0], yaw: () => 0, seconds: 1, kind,
    set(me) { if (view === 'head') me.view = 'head'; if (view === 'scoped') me.scoped = true },
    draw(me, figures) { hidden &&= !me.visible && !figures.length && (view === 'wall' ? me.back > 0 && me.back < 9 : me.back === 0) },
  })
  check(hidden && (view !== 'wall' || r.rows.every(({ eye }) => eye[2] + 1 < 7)), `${view}: the near eye deliberately hides the figure`)
}

for (const [name, dts] of FRAMES) {
  console.log(`frames of ${name}`)
  // (a) In the shop, stood still with the door behind, turning to look round it and back, at the pace the live run turns.
  for (const [where, x, z] of [['three metres in', 1000, 1032], ['a metre and a half in', 1001, 1018], ['beside the door', 988, 1014]]) for (const [pace, most] of [['slowly', 0.9], ['at 1.5 rad a second', 1.5]]) {
    const turn = 1.4, secs = turn * 1.875 / most, yaw = (t) => PI + turn * (smooth(0.5, 0.5 + secs, t) - 2 * smooth(1 + secs, 1 + 3 * secs, t) + smooth(1.5 + 3 * secs, 1.5 + 4 * secs, t))
    smoothly(`stood ${where}, turning ${pace}`, play({ dts, at: () => [x, z], yaw, pitch: (t) => -0.08 - 0.04 * smooth(0.5, 3, t), seconds: 2 + 4 * secs, kind: shop }))
  }
  // (b) From the street in at the door, round to face it, and out again.
  for (const [pace, speed] of [['walking', 14.4], ['running', 45]]) for (const pitch of [-0.1, -0.3]) {
    // (Up to its pace and down from it over 0.4 s.)
    const way = 90, ramp = 0.4, T = way / speed, go = (from, t) => { const u = Math.max(0, Math.min(T + ramp, t - from)), up = (v) => speed * v * v / (2 * ramp); return u < ramp ? up(u) : u > T ? way - up(T + ramp - u) : speed * (u - ramp / 2) }
    const there = 0.5 + T + ramp, turned = there + 3.4
    const at = (t) => [1000, 955 + go(0.5, t) - go(turned + 0.3, t)]
    smoothly(`${pace} in at the door and out again, looking ${pitch}`, play({ dts, at, yaw: (t) => PI + PI * smooth(there + 0.2, turned, t), pitch: () => pitch, seconds: turned + 0.3 + way / speed + 1.2, kind: shop }))
  }
  // (c) Along the street: past lamp posts a cell or three thick on either hand, and a trunk: the eye stays as far back as it was and
  // goes round one that stands where it would go. (It came in from 4.7 m to 1.9 m for each, and out again: #2590.) And under an awning.
  for (const [what, boxes] of [
    ['a post 3 cells thick, close on the right', [box(994, 997, F, F + 60, 1060, 1063)]],
    ['a post a cell thick, close on the right', [box(995, 996, F, F + 60, 1060, 1061)]],
    ['a post where the eye goes', [box(992, 995, F, F + 60, 1060, 1063)]],
    ['a post on the left', [box(1005, 1008, F, F + 60, 1060, 1063)]],
    ['an awning', [box(980, 1030, F + 22, F + 25, 1050, 1070)]],
    ['a trunk 5 cells thick', [box(993, 998, F, F + 60, 1060, 1065)]],
  ]) for (const [pace, speed] of [['walking', 14.4], ['running', 45]]) {
    const r = play({ dts, at: (t) => [1000, 990 + speed * t], yaw: () => PI, pitch: () => -0.12, seconds: 160 / speed, kind: world(...boxes) })
    if (what === 'an awning') { smoothly(`${pace} past ${what}`, r, { hidden: 0.1 }); continue }
    smoothly(`${pace} past ${what}`, r, { hidden: pace === 'walking' ? 1.9 : 0.6 })
    check(r.near >= 0.93 * r.most, `and the eye stays back: never nearer than ${(r.near / 10).toFixed(2)} of ${(r.most / 10).toFixed(2)} m`)
  }
  // Taking aim with something between the eye and the body's own side: nothing stays across the middle of the picture nearer than the body,
  // and the eye gets past it as smoothly as past anything. (A trunk stood on the reticle for as long as the aim was held: #2590.)
  for (const [what, boxes] of [
    ['a trunk 5 cells thick', [box(988, 993, F, F + 60, 985, 990)]],
    ['a pillar of a porch', [box(985, 992, F, F + 40, 984, 991)]],
    ['the corner of a house', [box(900, 992, F, F + 60, 940, 986)]],
  ]) {
    const aims = (me, t) => { me.weapon = t > 1 ? { shoulder: true, ads: t < 2.5 } : null }
    const onto = (r) => r.rows.filter(({ t, eye, head, yaw, pitch }) => {
      const look = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)], to = look.reduce((n, v, a) => n + v * (head[a] - eye[a]), 0)
      if (t < 1.5 || t > 2.5) return false
      for (let s = 0; s < to; s += 0.25) if (world(...boxes)(...eye.map((v, a) => Math.floor(v + look[a] * s)))) return true
      return false
    }).length
    const still = play({ dts, at: () => [1000, 1000], yaw: () => PI, seconds: 5, set: aims, kind: world(...boxes) }), over = onto(still)
    if (process.env.ROWS && what === process.env.ROWS && dts.length === 1 && dts[0] === 1 / 60) for (const r of still.rows) if (r.t > 0.95) console.log(r.t.toFixed(2), ...r.eye.map((v, a) => (v - r.head[a]).toFixed(1)))
    check(over === 0 && still.inside === 0 && still.last >= 0.8 * still.most, `taking aim past ${what}, it is not in the middle of the picture (${over} frames): ${say(still)}, ${(still.last / 10).toFixed(2)} at the end`)
  }
  // In at the door looking along the street or half back, where its sides come between sooner than its middle does.
  for (const eighths of [5, 10, 11, 12]) for (const [pace, speed, from] of [['walking', 14.4, 975], ['running', 45, 915]]) {
    smoothly(`${pace} in at the door, looking ${eighths} eighths round`, play({ dts, at: (t) => [1001, from + speed * t], yaw: () => eighths * PI / 8, pitch: () => -0.3, seconds: (1045 - from) / speed, kind: shop }))
  }
  smoothly('walking in at the door, looking along the street', play({ dts, at: (t) => [1000, 975 + 14.4 * t], yaw: () => 1.5 * PI, seconds: 5, kind: shop }))
  smoothly('running in by the side of the door', play({ dts, at: (t) => [1002, 915 + 45 * t], yaw: () => PI / 8, seconds: 130 / 45, kind: shop }))
  // Looking up and down with an awning over the eye: only close beside the way back, it hides nobody and is no cause to cut.
  smoothly('looking down from under an awning', play({ dts, at: () => [1000, 1000], yaw: () => PI, pitch: (t) => 0.4 - 0.8 * smooth(0.5, 2.5, t), seconds: 3.5, kind: world(box(900, 1100, F + 22, F + 25, 900, 990)) }))
  // Arrived and standing off, then walking with a wall behind: the eye's own place comes nearer, and the eye stays where the wall has it.
  const off = play({ dts, at: (t) => [1000 + 14.4 * (t < 1 ? 0 : t < 1.4 ? (t - 1) ** 2 / 0.8 : t - 1.2), 1000], yaw: () => PI, seconds: 6, set: (me, t) => { if (t <= dts[0] + 1e-9) me.standOff = 1 }, kind: world((_x, _y, z) => z < 970) })
  check(off.near > 24 && off.inside === 0 && off.worst <= 0.1, `walking off from where one arrived, a wall behind: ${say(off)}`)
  smoothly('turning by a lamp post', play({ dts, at: () => [1000, 1000], yaw: (t) => 2 * PI * smooth(0.5, 8, t), seconds: 8.5, kind: world(box(1015, 1018, F, F + 60, 1020, 1023)) }), { hidden: 0.3 })
  // Nor does stopping behind one bring the eye in.
  const stood = play({ dts, at: (t) => [1000, 1000 + Math.min(27, 14.4 * t)], yaw: () => PI, seconds: 5, kind: world(box(994, 997, F, F + 60, 1012, 1015)) })
  check(stood.near >= 0.93 * stood.most && stood.worst <= JERK && stood.inside === 0, `stopped with a post between, the eye stays: ${say(stood)}`)
  // A flick of the mouse gives no warning: the eye may hurry, but it is in no wall, and not long behind one.
  for (const [x, z] of [[1000, 1032], [1001, 1018], [988, 1014], [989, 1009]]) {
    const r = play({ dts, at: () => [x, z], yaw: (t) => PI + 3 * smooth(0.5, 0.9, t) - 2.4 * smooth(1.6, 1.85, t), seconds: 3, kind: shop })
    check(r.inside === 0 && r.longest <= 0.35, `a flick round in the shop at ${x}, ${z}: ${r.inside} frames in a wall, ${r.longest.toFixed(2)} s behind one`)
  }
  // What is built behind someone while the eye is past it: the eye comes to this side of it, and not on into their head.
  for (const [what, b] of [['a ball of brick 2.8 m across', (x, y, z) => (x - 1000) ** 2 + (y - F - 14) ** 2 + (z - 972) ** 2 < 196], ['a wall', box(940, 1060, F, F + 40, 983, 986)]]) {
    let now = 0
    const built = play({ dts, at: () => [1000, 1000], yaw: () => PI, seconds: 3, set: (_me, t) => { now = t }, kind: (x, y, z) => (y < F || (now > 1 && b(x, y, z)) ? 8 : 0) }), rest = built.last
    check(rest > 8 && rest < 20 && built.inside === 0 && built.near > rest - 3 && built.longest <= 0.35, `${what} built behind: the eye comes to ${(rest / 10).toFixed(2)} m back and never nearer than ${(built.near / 10).toFixed(2)} m, ${built.longest.toFixed(2)} s behind it`)
  }
  // Set down elsewhere, it is at its place there in the first frame and stays.
  const down = play({ dts, at: (t) => (t < 1 ? [1000, 900] : [1000, 1032]), yaw: () => PI + 1, seconds: 2, kind: shop }), after = down.rows.filter((r) => r.head[2] > 1000)
  check(after.length > 5 && after.every((r) => Math.abs(r.far - after[0].far) < 0.5 && !r.in && !r.wall), `set down in the shop, the eye is where it stays (${(after[0].far / 10).toFixed(2)} m back, then ${(after.at(-1).far / 10).toFixed(2)} m)`)
}
// Out of a car, the eye comes over from where the car's was: no corner on that way has it inside.
{
  const pose = { x: 100, y: 20, z: 100, yaw: 0, pitch: -0.1 }, kind = (x, y, z) => ((x >= 1010 && z >= 1015) || (x === 983 && y === 209 && z === 1037) ? 7 : 0)
  const me = person({ send() {}, wake() {}, own: true, kind, input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {} }, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.walk(true, false, { x: 98, y: 21, z: 104 })
  let inside = 0
  for (let i = 0; i < 60; i++) { me.frame(1 / 60); if (kind(Math.floor(pose.x * 10), Math.floor(pose.y * 10), Math.floor(pose.z * 10))) inside++ }
  check(inside === 0, `out of a car past a corner: ${inside} frames in a wall`)
}
// Setting off and stopping through uneven frames (#1924). A start of 0.1 s in one frame was taken for a body put somewhere: for two
// frames it was drawn where the solver had it, not on to the time of the frame, and then came on whole. Standing in the street and
// looking one way, the eye went 0.15 m in a frame of 33 ms that nothing else moved in. The motor is the core's own: 300 cells/s²
// up to 45, and 0.62 of it down. What the solver's body does itself in a long frame is its own: the picture adds less to it than the playtest's bound, and nothing
// once the body goes evenly. Where the body keeps under that bound (`all`), so does the eye.
{
  const motor = (changes) => {
    const h = 1 / 1200, way = [0]
    let x = 0, v = 0
    for (let i = 0; i < 6000; i++) { const aim = changes.reduce((a, [t, to]) => (i * h >= t ? to : a), 0), most = (aim ? 300 : 186) * h; v += Math.max(-most, Math.min(most, aim - v)); x += v * h; way.push(x) }
    return (t) => { const u = Math.max(0, t / h), i = Math.min(5999, Math.floor(u)); return way[i] + (way[i + 1] - way[i]) * (u - i) }
  }
  const even = (n) => Array(n).fill(1 / 30)
  for (const [what, lens, { all, stop }] of [
    ['setting off through frames of 100, 50 and 33 ms, as one live run did', [0.1, 0.05, ...even(4), 0.05], { all: false }],
    ['setting off through one of 67 ms', [1 / 30, 1 / 15], { all: false }],
    ['setting off through one of 50 ms', [0.05], { all: true }],
    ['stopping through one of 67 ms, as that run did', [1 / 30, 1 / 15, 1 / 30, 0.05], { all: true, stop: true }],
  ]) for (const before of [0, 1 / 120, 1 / 60, 1 / 30]) {
    const when = 31 / 30 - 1 / 120 - before, go = motor(stop ? [[0.1, 45], [when, 0]] : [[when, 45]])
    const { rows, worst } = play({ dts: [...even(31), ...lens, ...even(60)], at: (t) => [1000, 1000 + go(t)], yaw: () => PI, seconds: 2.6, kind: () => 0 })
    const jerk = (i, of) => Math.hypot(...[0, 1, 2].map((a) => of(rows[i])[a] - of(rows[i - 1])[a] - (of(rows[i - 1])[a] - of(rows[i - 2])[a]) * rows[i].dt / rows[i - 1].dt)) / 10
    let added = 0, settled = 0
    // (An answer is heard a frame after what it tells of: what the body did of its own is in this frame's, the last one's or the one's before.)
    for (let i = 20; i < rows.length; i++) {
      const eye = jerk(i, (r) => r.eye), own = Math.max(jerk(i, (r) => r.own), jerk(i - 1, (r) => r.own))
      if (own < 0.02) settled = Math.max(settled, eye)
      added = Math.max(added, eye - own)
    }
    check(added <= JERK && settled <= 0.03 && (!all || worst <= JERK), `${what}, ${Math.round(before * 1000)} ms before: the eye jerks ${worst.toFixed(3)} m a frame at the most, ${added.toFixed(3)} m more than the body, and ${settled.toFixed(3)} m once the body goes evenly`)
  }
}
// The same with the core itself, not a stand-in: `person.ts` takes the speed it tells (`Told.live`) to be along the body's front as it
// tells that (`Told.moves`), whichever way the body faces and whichever way it goes against that. Were it not, a run would be drawn off its
// line. (In the streamed city the core goes on 0.1 s in one call, elsewhere 67 ms: a longer frame is given to it here in two halves, which is the same.)
{
  const wasm = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
  /** Someone who stands, runs with `keys` down from frame `off`, and from frame `turn` with `then`, through the frames `lens(i)` of the core's own motor. */
  const run = ({ yaw, keys, then = [], off, turn, frames, lens, horizon = 0.1, act }) => {
    const core = new WebAssembly.Instance(wasm, {}).exports, low = [691, 515, 4079], pad = []
    // (On a floor of its own over the town: a sprint is into a wall of it before it is done.)
    for (let z = 3950; z < 4210; z++) pad.push(560, 820, 512, z, 8)
    const { words: floor } = rows(pad, [560, 512, 3950, 820, 513, 4210])
    const at = core.edits_room(floor.length)
    new Int32Array(core.memory.buffer, at, floor.length).set(floor)
    core.world_edit(-1)
    core.living_figure(...low, ...BODY)
    const id = core.living_last(), motor = numbers(ON_FOOT), room = core.edits_room(motor.length)
    new Float32Array(core.memory.buffer, room, motor.length).set(motor)
    core.living_motor(id, motor.length)
    const asks = []
    let down = new Set()
    const pose = { x: 69.3, y: low[1] / 10 + 1.65, z: 408, yaw, pitch: -0.1 }
    const me = person({ send: (a) => asks.push(a), wake() {}, own: true, kind: () => 0, input: { held: (k) => down.has(k), turn: () => [0, 0], stick: [0, 0], push: () => () => {} }, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
    me.walk(true)
    const made = createToldScratch().told
    made.figures.push({ id, com: BODY.map((v) => v / 2) })
    me.heard({ figure: id, bodies: 1 }, made)
    const words = (at, n) => new Uint32Array(core.memory.buffer, at, n).slice()
    let was = null, untrue = 0, top = 0, start = null, aside = 0, astray = 0
    const eyes = [], owns = []
    for (let i = 0; i < frames; i++) {
      if (i === off) down = new Set([...keys, 'ShiftLeft'])
      if (i === turn) down = new Set(then.length ? [...then, 'ShiftLeft'] : [])
      const dt = lens(i)
      asks.length = 0
      me.frame(dt)
      eyes.push([pose.x * 10, pose.z * 10, dt])
      if (start && i > off + 4 && i < turn) {
        // How far the figure is drawn from the line the core's body goes along.
        const d = [was[0] - start[0], was[2] - start[2]], f = me.figure.at
        aside = Math.max(aside, Math.abs((f[0] - start[0]) * d[1] - (f[2] - start[2]) * d[0]) / Math.hypot(...d))
      }
      const f = [...me.figure.at]
      if (act?.at === i) act.do(core, id, was)
      for (const a of asks) if (a.walk) core.living_walk(id, a.walk.heading, a.walk.go, a.walk.side, a.walk.rise, a.walk.jump ? 1 : 0)
      let steps = 0, simDt = 0, n = 0
      for (let k = 0; k < (dt > 1 / 15 ? 2 : 1); k++) { n = core.bodies_advance(dt > 1 / 15 ? dt / 2 : dt); steps += core.bodies_last_steps(); simDt += core.bodies_last_pose_dt() }
      const said = read(words(core.bodies_words(), n)), at = core.bodies_draw_moves()
      const drawMoves = words(at, 2 + words(at, 2)[1]), move = said.moves.find((m) => m.id === id), live = said.live.find((l) => l.id === id)
      me.heard({ step: true, steps, simDt, poseHorizon: horizon, bodies: 1, drawMoves }, said)
      if (i === off - 1) start = [...move.pos]
      if (i > off + 12 && i < turn) {
        // Going evenly, the way it went over the step is its speed, all of it along its front.
        const [x, y, z, w] = move.rot, front = [1 - 2 * (y * y + z * z), 2 * (x * z - w * y)], v = [0, 2].map((a) => (move.pos[a] - was[a]) * 120 / steps)
        top = Math.max(top, Math.hypot(...v))
        untrue = Math.max(untrue, Math.hypot(v[0] - live.speed * front[0], v[1] - live.speed * front[1]))
      }
      was = [...move.pos]
      // And how far it was drawn from where the body then was, once something has thrown or moved the body.
      if (act && i > act.at + 1) astray = Math.max(astray, Math.hypot(f[0] - was[0], f[2] - was[2]))
      owns.push([was[0], was[2], dt])
    }
    const jerk = (r, i) => Math.hypot(...[0, 1].map((a) => r[i][a] - r[i - 1][a] - (r[i - 1][a] - r[i - 2][a]) * r[i][2] / r[i - 1][2])) / 10
    let added = 0
    for (let i = off - 2; i < frames - 2; i++) added = Math.max(added, jerk(eyes, i) - Math.max(jerk(owns, i), jerk(owns, i - 1), jerk(owns, i - 2)))
    return { added, untrue, top, aside, astray }
  }
  // (The frames are a live run's, at 84.5 s of it: there the eye went 0.15 m in the sixth, where the body went evenly.)
  const live = new Map([[42, 0.1], [43, 0.05], [48, 0.05], [72, 1 / 15], [75, 0.05]])
  for (const [what, yaw, keys] of [['ahead', 0, ['KeyW']], ['ahead on a slant', 2.1, ['KeyW']], ['back', 0.7, ['KeyS']], ['sideways', 0, ['KeyD']], ['ahead and to the left', -1.2, ['KeyW', 'KeyA']]]) {
    const { added, untrue, top, aside } = run({ yaw, keys, off: 40, turn: 72, frames: 100, lens: (i) => live.get(i) ?? 1 / 30 })
    check(untrue < 0.1 && top > 44, `the core's word of the speed of someone who runs ${what} is their speed (${untrue.toFixed(3)} cells/s out, of ${top.toFixed(0)})`)
    check(added <= 0.03 && aside <= 0.3, `and through the frames of that live run the eye jerks ${added.toFixed(3)} m a frame more than the core's body at the most, and the figure keeps to its line (${(aside / 10).toFixed(3)} m)`)
  }
  // Turned round, aside or stopped at a full run, through any mix of frames: the speed changes by more in a step than the core's word at its
  // end alone bears out, and what the picture was out by was let go whole: 0.9 m in a frame, and 1.5 with no word of the core's at all.
  {
    let seed = 7
    const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647, all = []
    for (const yaw of [0, PI / 2, 2.1]) for (const then of [['KeyS'], ['KeyD'], ['KeyA', 'KeyS'], []]) for (let k = 0; k < 25; k++) {
      const some = Array.from({ length: 12 }, () => [1 / 60, 1 / 30, 0.05, 1 / 15, 0.1][Math.floor(next() * 5)])
      all.push(run({ yaw, keys: ['KeyW'], then, off: 20, turn: 50, frames: 78, lens: (i) => (i < 48 + k % 3 ? 1 / 30 : some[(i - 48 - k % 3) % 12]) }).added)
    }
    all.sort((a, b) => a - b)
    // (At 7 m/s: what is out by a step's change of speed grows with the speed. At 4.5 it was 0.25.)
    check(all.at(-1) <= 0.36 && all[270] <= 0.1, `${all.length} turns and stops at a run through frames of 17 to 100 ms: the eye jerks ${all.at(-1).toFixed(3)} m a frame more than the body at the most, ${all[270].toFixed(3)} in nine of ten`)
  }
  // Turned right round, in the very frame the uneven ones begin: half round, none of the speed is along the front the core tells it by.
  for (const yaw of [0, PI / 2, 2.1]) {
    const { added } = run({ yaw, keys: ['KeyW'], then: ['KeyS'], off: 20, turn: 50, frames: 90, lens: (i) => (i < 50 ? 1 / 30 : [1 / 30, 1 / 30, 0.1, 1 / 30, 1 / 60, 0.1][(i - 50) % 6]) })
    check(added <= 0.25, `turned right round at a run as frames of 100 ms come, looking ${yaw.toFixed(1)}: the eye jerks ${added.toFixed(3)} m a frame more than the body`)
  }
  // Thrown where they stand, or put elsewhere at a run, nobody has asked to go so, and what the picture is out by is not to be carried over.
  const uneven = (at) => (i) => (i < at ? 1 / 30 : i === at ? 0.1 : 1 / 60)
  const thrown = run({ yaw: Math.atan2(70, -100), keys: [], off: 20, turn: 90, frames: 90, lens: uneven(40), act: { at: 40, do: (core, id) => core.living_kick(id, 70, 0, 100) } })
  const put = run({ yaw: 0, keys: ['KeyW'], off: 20, turn: 90, frames: 90, lens: uneven(60), act: { at: 60, do: (core, id, [x, y, z]) => core.living_place(id, x + 20, y, z, 0, Math.SQRT1_2, 0, Math.SQRT1_2) } })
  check(thrown.astray <= 1.5, `thrown where they stand, they are drawn on their way and not beside it (${(thrown.astray / 10).toFixed(3)} m from the body at the most)`)
  check(put.astray <= 1, `and put 2 m aside at a run, they are drawn there, and as far along (${(put.astray / 10).toFixed(3)} m)`)
  // Not to be drawn on at all (`ahead=0`), it is drawn where it is: what it is out by then is no fault to fade.
  const still = run({ yaw: 0, keys: ['KeyW'], off: 20, turn: 80, frames: 80, lens: () => 1 / 30, horizon: 0 })
  check(still.added <= 0.01, `not drawn on at all, a run is as even as the body's (${still.added.toFixed(3)} m more)`)
}
// Landing at any frame rate: the eye goes down with the knees and comes back (#2590). Stepped the plain way, the dip grew
// by itself in every frame over 77 ms, and on a busy machine the camera left for orbit after one jump.
{
  const G = 98.1, H = 40, down = Math.sqrt(2 * H / G), at = (t) => { const s = t - 0.5; return [1000, 1000, s < 0 ? H : s < down ? H - G * s * s / 2 : 0] }
  const low = []
  for (const [name, dts] of [['6 ms', [1 / 165]], ['17 ms', [1 / 60]], ['50 ms', [1 / 20]], ['100 ms', [0.1]], ['200 ms', [0.2]], ['6 ms with one of 100 as it lands', [1 / 165]]]) {
    const uneven = name.includes('one of') ? [...Array(Math.round((0.5 + down) * 165)).fill(1 / 165), 0.1, ...Array(400).fill(1 / 165)] : dts
    const r = play({ dts: uneven, at, yaw: () => 0, seconds: 4, kind: world() }), after = r.rows.filter((x) => x.t > 0.5 + down)
    // How high the eye is over the head's own height, once down (cells): what the dip and the settling make of it.
    const over = after.map((x) => x.eye[1] - r.rows.at(-1).eye[1]), top = Math.max(...over.slice(Math.ceil(0.35 / uneven[0]))), end = Math.abs(over.at(-2))
    low.push(Math.min(...over))
    check(top < 3 && end < 0.2, `down from ${H / 10} m in frames of ${name}: at the most ${(top / 10).toFixed(2)} m over its place after, ${(end / 10).toFixed(3)} m off it at the end`)
  }
  check(low[0] < -0.3 && Math.abs(low[0] - low[1]) < 0.2, `the knees give as far at 165 frames a second as at 60 (${(low[0] / 10).toFixed(2)} and ${(low[1] / 10).toFixed(2)} m)`)
  // The spring itself: one long step is many short ones, under, at and over its critical damping.
  for (const [k, c] of [[169, 19.5], [121, 22], [14, 7.5], [14, 9]]) {
    const one = [2, -30], many = [2, -30]
    stepSpring(one, k, c, 0.4); for (let i = 0; i < 400; i++) stepSpring(many, k, c, 0.001)
    check(Math.hypot(one[0] - many[0], one[1] - many[1]) < 1e-6 && Math.abs(one[0]) < 2, `a spring of ${k} and ${c} goes in one step of 0.4 s where 400 take it`)
  }
}
// What it looks along in a frame is bounded, however fast one runs, turns and comes in from standing off. (The first frame looks along all of them.)
{
  let rays = 0, most = 0
  const stands = Object.assign(() => false, { clearWayFast: () => { rays++; return 1 } }), eye = footEye(stands)
  for (let i = 0; i < 300; i++) {
    const t = i / 30 + (i % 4 === 3 ? 0.05 : 0), round = i % 40 === 39 ? (i + 16) * 0.05 : i * 0.05, far = 46 + 180 * Math.exp(-t)
    rays = 0
    eye.room([1000 + 45 * t, 200, 1000], [Math.cos(round) * far, 5, Math.sin(round) * far], 1 / 30)
    if (i) most = Math.max(most, rays)
  }
  // (Seven of them short ones, down the way its own place goes: `stepAside`.)
  check(most <= 44, `the most it looks along in a frame after the first: ${most} ways`)
}
// A place that is no number does not hang the frame, and the eye is right again after it.
{
  const eye = footEye(() => false), off = [0, 5, 46]
  check(eye.room([0, 0, 0], off, 1 / 60) === 1 && eye.room([NaN, 0, 0], off, 1 / 60) === 1 && eye.room([0, 0, 0], [NaN, 0, 46], 1 / 60) === 1 && eye.room([0, 0, 0], off, 1 / 60) === 1, 'a place that is no number is passed over')
}

console.log(failures.length ? `person-camera: ${failures.length} failed` : 'person-camera: ok')
process.exit(failures.length ? 1 : 0)
