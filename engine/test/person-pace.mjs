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
const walk = ({ dts, at, seconds = 3, own = false, kind = () => 0, head = false, push = null, late = () => false, before = () => {} }) => {
  const asks = [], from = []
  const pose = { x: 100, y: 20, z: 100, yaw: Math.PI / 2, pitch: -0.1 }
  const me = person({ send: (a) => asks.push(a), wake() {}, own, kind, input: { held: (k) => k === 'KeyW' || k === 'ShiftLeft', turn: () => [0, 0], stick: [0, -1], push: () => () => {} }, hud, pose, folk: { from, draw() {}, drop() {} }, seed: 1 })
  if (head) me.view = 'head'
  if (push) me.footPushOut = push
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id: ID, com: COM })
  me.heard({ figure: ID, bodies: 1 }, made)
  const word = (p) => { const w = Uint32Array.of(5, 8, ID, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(w.buffer); f.set(p, 3); f[9] = 1; return w }
  let solver = 0, owed = 0, took = 0, sent = null, frameAt = 0, sampleAt = 0
  const answer = () => {
    owed += sent.tick
    let steps = 0
    while (owed >= STEP - 1e-9) { owed -= STEP; solver += STEP; steps++ }
    const { told } = createToldScratch(), drawAt = at(solver - STEP + owed), whole = at(solver)
    told.moves.push({ id: ID, pos: whole, rot: [0, 0, 0, 1] })
    told.live.push({ id: ID, speed: 0, feet: 1, touches: 0, go: 1, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
    took = sent.tick
    me.heard({ step: true, steps, simDt: took, bodies: 1, drawMoves: word(drawAt) }, told)
    // (What the page's bridge does for a core that is not the body's own.)
    if (!own) me.drawn?.(drawAt, took)
    sampleAt = sent.at
    sent = null
  }
  const eyes = [], figures = []
  let unsent = 0
  for (let i = 0; frameAt < seconds; i++) {
    const dt = dts[i % dts.length]
    if (sent && !late(i)) answer()
    frameAt += dt; unsent += dt
    before(me, i, frameAt)
    if (!own) me.ahead?.(Math.min(0.1, frameAt - sampleAt))
    const n = asks.length
    me.frame(dt)
    if (own) { const a = asks.slice(n).find((v) => v.tick); if (a) sent = { tick: a.tick, at: frameAt } }
    else if (!sent) { sent = { tick: unsent, at: frameAt }; unsent = 0 }
    if (frameAt > 0.7 && me.feet) { from[0](null, 0); eyes.push([pose.x, pose.y, pose.z, dt]); figures.push([...me.figure.at, dt]) }
  }
  return { eyes, figures, me }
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
// Down to the ground at the end of a jump or a fall: the feet are not drawn under it.
{
  const FLOOR = 180, rest = FLOOR + FEET
  const { figures } = walk({ dts: [1 / 60, 1 / 30], at: (t) => [1000 + 45 * t, Math.max(rest, 330 - 60 * t), 1000], kind: (_x, y) => (y < FLOOR ? 1 : 0) })
  const low = Math.min(...figures.map((f) => f[1])) - FLOOR
  check(low > -0.01, `at the end of a fall its feet stop on the ground (${(low / 10).toFixed(3)} m over it)`)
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
  check(Math.abs(figures.at(-1)[0] - 1045) < 1e-3 && Math.abs(me.feet.at[0] - 1045) < 1e-3, 'stopped, it stands where the solver has it')
}

console.log(failures.length ? `person-pace: ${failures.length} failed` : 'person-pace: ok')
process.exit(failures.length ? 1 : 0)
