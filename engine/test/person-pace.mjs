// Someone walking goes on at one pace on screen whatever the frames are (#1924). The solver moves the body by the time a frame
// took and the next frame drew it there: a 33 ms frame after one of 17 drew a short frame's way, the next a long one's, and the
// eye behind jerked 0.07 m at every change. Now the body is drawn on to the time of the frame, and never into what stands.
//
//   node engine/test/person-pace.mjs
const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stub(), querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { person } = await import('../page/person.ts')
const { createToldScratch } = await import('../page/told.ts')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const ID = 7, STEP = 1 / 120, COM = [2, 8, 1], FEET = COM[1] + 3.1
const hud = { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }

/**
 * Walks someone along x through frames of `dts`, each drawn from what the frame before it asked for. `at(t)`: where the solver
 * has the body at its own time `t`; it goes in whole steps, and says where between two of them the time asked for falls.
 */
const walk = ({ dts, at, seconds = 3, own = false, kind = () => 0, head = false, push = null, late = () => false, before = () => {}, air = () => false, horizon = 0.1, cap = Infinity, rate = 1, onFoot }) => {
  const asks = [], from = []
  const pose = { x: 100, y: 20, z: 100, yaw: Math.PI / 2, pitch: -0.1 }
  const me = person({ send: (a) => asks.push(a), wake() {}, own, kind, input: { held: (k) => k === 'KeyW' || k === 'ShiftLeft', turn: () => [0, 0], stick: [0, -1], push: () => () => {} }, hud, pose, folk: { from, draw() {}, drop() {} }, seed: 1, onFoot })
  if (head) me.view = 'head'
  if (push) me.footPushOut = push
  if (own) me.clock = rate
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id: ID, com: COM })
  me.heard({ figure: ID, bodies: 1 }, made)
  const word = (p) => { const w = Uint32Array.of(5, 8, ID, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(w.buffer); f.set(p, 3); f[9] = 1; return w }
  let solver = 0, owed = 0, took = 0, sent = null, frameAt = 0, off = 0
  const answer = () => {
    took = Math.min(cap, sent.tick); owed += took
    let steps = 0
    while (owed >= STEP - 1e-9) { owed -= STEP; solver += STEP; steps++ }
    const { told } = createToldScratch(), drawAt = at(solver - STEP + owed), whole = at(solver)
    told.moves.push({ id: ID, pos: whole, rot: [0, 0, 0, 1] })
    told.live.push({ id: ID, speed: 0, feet: air(solver) ? 0 : 1, touches: 0, go: 1, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
    me.heard({ step: true, steps, simDt: took, poseHorizon: horizon, bodies: 1, drawMoves: word(drawAt) }, told)
    // (What the page's bridge does for a core that is not the body's own.)
    if (!own) me.drawn?.(drawAt, took, horizon)
    sent = null
  }
  const eyes = [], figures = []
  let unsent = 0
  for (let i = 0; frameAt < seconds; i++) {
    const dt = dts[i % dts.length]
    if (sent && !late(i)) answer()
    frameAt += dt; unsent += dt
    before(me, i, frameAt)
    const n = asks.length
    me.frame(dt)
    if (own) { const a = asks.slice(n).find((v) => v.tick); if (a) sent = { tick: a.tick } }
    else if (!sent) { sent = { tick: unsent }; unsent = 0; me.asked?.(0) }
    if (frameAt > 0.7 && me.feet) { from[0](null, 0); eyes.push([pose.x, pose.y, pose.z, dt]); figures.push([...me.figure.at, dt]); off = Math.max(off, Math.abs(me.feet.at[0] - at(solver)[0])) }
  }
  return { eyes, figures, me, off, from, answer: () => sent && answer() }
}
/** The most a point leaves its way by in one frame (m), each frame's way held against the last one's by their lengths. */
const jerk = (rows, scale = 1) => {
  let worst = 0
  for (let i = 2; i < rows.length; i++) { const k = rows[i][3] / rows[i - 1][3]; worst = Math.max(worst, Math.hypot(...[0, 1, 2].map((a) => rows[i][a] - rows[i - 1][a] - (rows[i - 1][a] - rows[i - 2][a]) * k)) * scale) }
  return worst
}
const run = (v) => (t) => [1000 + v * t, 200, 1000]

for (const own of [false, true]) {
  const whose = own ? 'a shared world' : 'a world of one\'s own'
  for (const [name, dts] of [['17 and 33 ms by turns', [1 / 60, 1 / 30]], ['17, 33 and 50 ms', [1 / 60, 1 / 60, 1 / 30, 1 / 60, 1 / 20]], ['17 ms', [1 / 60]], ['7 ms', [1 / 144]]]) for (const head of [false, true]) {
    const { eyes, figures } = walk({ dts, at: run(45), own, head })
    const eye = jerk(eyes), figure = head ? 0 : jerk(figures, 0.1)
    check(eye <= 0.03 && figure <= 0.03, `in ${whose}, running through frames of ${name}, the eye ${head ? 'in the head' : 'behind'} jerks ${eye.toFixed(3)} m at the most${head ? '' : ` and the figure ${figure.toFixed(3)} m`}`)
  }
  // The solver's answer comes a frame late now and then.
  const { eyes } = walk({ dts: [1 / 60, 1 / 30], at: run(45), own, late: (i) => i % 7 === 3 })
  check(jerk(eyes) <= 0.03, `in ${whose}, and with an answer that comes a frame late (${jerk(eyes).toFixed(3)} m)`)
}

// Up to a wall, where the solver stops the body: the picture does not go on into it, and does not spring back from it.
for (const dts of [[1 / 60, 1 / 30], [1 / 10], [1 / 60, 1 / 10]]) {
  const WALL = 1080, stop = WALL - 2
  const { figures } = walk({ dts, at: (t) => [Math.min(stop, 1000 + 45 * t), 200, 1000 + 10 * t], kind: (x) => (x >= WALL ? 1 : 0) })
  const x = figures.map((f) => f[0]), most = Math.max(...x), back = Math.max(...x.slice(1).map((v, i) => x[i] - v))
  const along = jerk(figures.filter((f) => f[0] > stop - 0.01).map((f) => [0, 0, f[2], f[3]]), 0.1)
  check(most <= stop + 1e-3 && x.at(-1) > stop - 1e-3, `into a wall through frames of ${dts.map((v) => Math.round(v * 1000)).join(' and ')} ms the body is never drawn in it (${((most - stop) / 10).toFixed(3)} m)`)
  check(back < 1e-3 && along < 0.01, `nor back out of it, and it slides along it evenly (${along.toFixed(3)} m)`)
}
// A parked car is no cell of the world: what keeps feet out of one keeps the picture out of it.
{
  const SIDE_AT = 1080, push = (x, _y, _z, radius, out) => { const deep = x + radius - SIDE_AT; if (deep <= 0) return null; out[0] = -deep; out[1] = 0; out[2] = 0; return out }
  const { figures } = walk({ dts: [1 / 60, 1 / 30], at: (t) => [Math.min(SIDE_AT - 3.5, 1000 + 45 * t), 200, 1000], push })
  const most = Math.max(...figures.map((f) => f[0])) - (SIDE_AT - 3.5)
  check(most < 1e-3, `nor is it drawn in a parked car (${(most / 10).toFixed(3)} m)`)
}
// Something one cell thick at the height of the eye is as hard as a wall.
for (const [up, y0] of [[4, 200], [8, 200], [11, 200], [13, 200], [14, 200.8]]) {
  const BAR = 1080, y = 200 - COM[1] + up, { eyes } = walk({ dts: [1 / 10], at: (t) => [Math.min(BAR - 2, 1000 + 45 * t), y0, 1000], kind: (x, cy) => (x >= BAR && cy === y ? 1 : 0), head: true })
  const most = Math.max(...eyes.map((e) => e[0] * 10))
  check(most <= BAR - 2 + 1e-3, `a bar a cell thick, ${up} cells up the body, stops the eye too (${((most - BAR) / 10).toFixed(2)} m short of it)`)
}
// Down to the ground at the end of a jump or a long fall: the feet are not drawn under it.
for (const [speed, dts] of [[60, [1 / 60, 1 / 30]], [200, [1 / 10]], [600, [1 / 30, 1 / 10]]]) {
  const FLOOR = 180, rest = FLOOR + FEET, high = rest + speed * 1.45, falls = (t) => high - speed * t > rest
  const { figures } = walk({ dts, at: (t) => [1000, Math.max(rest, high - speed * t), 1000], air: falls, kind: (_x, y) => (y < FLOOR ? 1 : 0) })
  const low = Math.min(...figures.map((f) => f[1])) - FLOOR
  check(low > -0.01, `at the end of a fall at ${speed / 10} m/s its feet stop on the ground (${(low / 10).toFixed(3)} m over it)`)
}
// The solver frees a body from what it is buried in by moving it a little way, in one step: that is no speed to go on at.
for (const by of [2, 3, 10, 18]) for (const dts of [[1 / 120, 1 / 10], [1 / 10]]) {
  const { figures } = walk({ dts, at: (t) => [1000 + (t > 1.5 ? by : 0), 200, 1000] })
  const x = figures.map((f) => f[0]), over = Math.max(...x) - 1000 - by
  check(over < 0.01, `moved ${by / 10} m in one step through frames of ${dts.map((v) => Math.round(v * 1000)).join(' and ')} ms, it is not drawn on past there (${(over / 10).toFixed(2)} m)`)
}
// The drawn steps fall between the solver's: one move is seen in two of them, half in each, and is no speed for that.
for (const hz of [120, 60]) for (const by of [4, 40]) {
  const mid = hz === 120 ? 1.5 : 1.5 - STEP, { figures } = walk({ dts: [1 / hz], at: (t) => [1000 + by * Math.min(1, Math.max(0, (t - mid) / STEP + 0.5)), 200, 1000] })
  const x = figures.map((f) => f[0]), over = Math.max(...x) - 1000 - by, halves = x.filter((v) => Math.abs(v - 1000 - by / 2) < by / 10).length
  check(halves > 0 && over < 0.01, `moved ${by / 10} m between two drawn steps at ${hz} fps, it is not drawn on past there (${(over / 10).toFixed(2)} m)`)
}
// A solver that can take only so much of a long frame: the body is drawn on no further than it can go, and does not come back.
for (const own of [false, true]) {
  const { figures } = walk({ dts: [1 / 60, 1 / 60, 1 / 10], at: run(45), own, cap: 1 / 15, horizon: 1 / 15 })
  const back = Math.max(...figures.slice(1).map((f, i) => figures[i][0] - f[0]))
  check(back < 1e-3, `where a step is cut short${own ? ', in a shared world' : ''}, the body does not go back (${(back / 10).toFixed(3)} m)`)
}
// In slow motion a step is too short to tell a speed by, and the body stops in it: it is not drawn on at the speed it ran at before.
{
  let slowed = 0
  const { figures } = walk({ dts: [1 / 60], at: (t) => [1000 + 45 * Math.min(t, 1.1), 200, 1000], own: true, seconds: 4, before: (me, _i, t) => { me.clock = t < 1 ? 1 : 0.15; slowed = t } })
  const over = figures.at(-1)[0] - 1049.5
  check(slowed > 3.9 && Math.abs(over) < 1e-3, `stopped in slow motion, it stands where the solver has it (${(over / 10).toFixed(3)} m past)`)
}
// A picture drawn with no frame of its own (a pause) shows the body where the eye was placed for it, whatever has been heard since.
{
  const { me, from, answer } = walk({ dts: [1 / 60, 1 / 30], at: run(45), seconds: 2 })
  const was = me.figure.at[0]
  answer()
  from[0](null, 0)
  check(me.figure.at[0] === was, `an answer heard in a pause does not move the figure (${((me.figure.at[0] - was) / 10).toFixed(3)} m)`)
}
// Set down elsewhere, it is drawn there at once and not on past it.
{
  const there = (t) => (t < 1.5 ? [1000 + 45 * t, 200, 1000] : [3000 + 45 * t, 200, 1000])
  const { figures } = walk({ dts: [1 / 60, 1 / 30], at: there })
  const i = figures.findIndex((f) => f[0] > 2500), over = figures.slice(i).map((f) => f[0])
  check(over.every((x, n) => !n || x > over[n - 1]) && over[0] < 3000 + 45 * 1.6 && figures[i - 1][0] < 1000 + 45 * 1.6, 'set down 200 m off, it is drawn there, and goes on from there')
}
// Stood still it is drawn where it stands; and what asks where its feet are is told the solver's word, not the picture's.
{
  const { figures, me } = walk({ dts: [1 / 60, 1 / 30], at: (t) => [1000 + 45 * Math.min(t, 1), 200, 1000], seconds: 2 })
  const { off } = walk({ dts: [1 / 60, 1 / 10], at: run(45) })
  check(off < 1e-3 && Math.abs(figures.at(-1)[0] - 1045) < 1e-3 && Math.abs(me.feet.at[0] - 1045) < 1e-3, 'stopped, it stands where the solver has it')
}
// Thrown out of a car they tumble down the road with the body that walks hidden under them, and it is set down wherever they
// are. Down a hill it was in the air the whole way, and as they got to their feet it landed: a fall of seconds, as an injury.
{
  const lands = (tumbles) => {
    const heard = [], drop = (t) => Math.max(0, Math.min(t, 1.6) - 0.8)
    walk({
      dts: [1 / 60], seconds: 2.2, at: (t) => [1000, 300 - 90 * drop(t), 1000], air: (t) => t > 0.8 && t < 1.6, onFoot: (m) => { if (m.kind === 'land') heard.push(m) },
      before: (me, _i, t) => { me.tumble = tumbles && t > 0.8 && t < 1.7 ? { on: 'prone', at: [1000, 300 - 90 * drop(t), 1000], yaw: 0, frame: [0, 0, 0, 1], t: 0, duration: 1 } : null },
    })
    return heard
  }
  const fell = lands(false), tumbled = lands(true)
  check(fell.length === 1 && fell[0].speed > 60, `someone who falls 7 m lands (${fell.map((m) => m.speed.toFixed(0))} cells/s)`)
  check(tumbled.length === 0, `someone who tumbles down as far does not land on top of it (${tumbled.length})`)
}

console.log(failures.length ? `person-pace: ${failures.length} failed` : 'person-pace: ok')
process.exit(failures.length ? 1 : 0)
