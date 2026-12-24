// Someone on foot in the sea (#2372, engine/page/swim.ts): the states and what ends each, breath, drowning, and what their
// hands may hold. First the states by themselves, then a real body (page/person.ts) told where it is by hand, then one that
// falls into a basin of the built core, dives, and climbs out up a quay. No browser, no GPU.
//   node games/voxels-world/test/swim.mjs      (after npm run core)
import assert from 'node:assert/strict'

const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, prepend() {}, remove() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth ??= 1280; globalThis.innerHeight ??= 720
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { BREATH, createSwim } = await import('../../../engine/page/swim.ts')
const { BODY, person } = await import('../../../engine/page/person.ts')
const { createToldScratch } = await import('../../../engine/page/told.ts')
const { PlayerHealth } = await import('../../../kits/combat/player-health.ts')
const { file } = await import('../../../kits/test/motion/cast.mjs')
const { course } = await import('../../../kits/test/motion/course.mjs')

let failed = 0, count = 0
const check = (what, fn) => { count++; try { fn(); console.log(`  ok   ${what}`) } catch (e) { failed++; console.log(`  FAIL ${what}: ${e.stack}`) } }
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b} ± ${by}`)

/** How deep the feet are of one afloat, and of one with a metre of water over their head. */
const AFLOAT = -14, DOWN = -28

// The states by themselves.
/** Somebody in the sea, `fps` frames a second. */
const swimmer = (y = AFLOAT, fps = 60) => {
  const swim = createSwim(), is = { feet: [0, y, 0], off: true, climbs: false }
  let without = 0
  const goes = (seconds) => { for (let i = 0; i < Math.round(seconds * fps); i++) { swim.felt(1 / fps, 0, is.off); without += swim.step(1 / fps, is) } }
  goes(0.5)
  return { swim, is, goes, get without() { return without } }
}
check('each state is entered and left as it says', () => {
  const { swim, is, goes } = swimmer(), to = (y, state, more = {}) => { is.feet = [0, y, 0]; Object.assign(is, { off: true, climbs: false }, more); goes(1 / 60); assert.equal(swim.state, state) }
  assert.equal(swim.state, 'surface')
  to(DOWN, 'under'); to(AFLOAT, 'surface')
  to(AFLOAT, 'climbingOut', { climbs: true }); to(10, 'climbingOut', { climbs: true }); to(28, 'dry', { off: false })
  const again = swimmer()
  again.is.climbs = true; again.goes(0.1); again.is.climbs = false; again.goes(1 / 60)
  assert.equal(again.swim.state, 'surface', 'let go over the sea they swim again')
  again.is.off = false; again.goes(1 / 60)
  assert.equal(again.swim.state, 'dry', 'feet on the ground, they wade')
  const below = swimmer(DOWN)
  below.is.climbs = true; below.goes(1 / 60)
  assert.equal(below.swim.state, 'climbingOut')
  assert.ok(below.swim.breath < 1, 'and breathe no sooner than their mouth is up')
})
check('the mouth a hand over or under the sea does not flicker between them', () => {
  const { swim, is, goes } = swimmer(DOWN), seen = []
  for (let i = 0; i < 60; i++) { is.feet = [0, -15.5 + 0.4 * Math.sin(i), 0]; goes(1 / 60); seen.push(swim.state) }
  assert.deepEqual([...new Set(seen)], ['under'])
})
check('a jump or a fall under sea level is no swim, as in a road tunnel', () => {
  const swim = createSwim()
  let up = 38
  for (let i = 0; i < 180; i++) { up -= 98 / 60; if (up < -38) up = 38; swim.felt(1 / 60, up, true); swim.step(1 / 60, { feet: [0, -40, 0], off: true, climbs: false }); assert.equal(swim.state, 'dry') }
})
check('a breath lasts 30 s and is back in 4', () => {
  const { swim, is, goes } = swimmer()
  is.feet = [0, DOWN, 0]; goes(15); near(swim.breath, 0.5, 0.001, 'half way')
  is.feet = [0, AFLOAT, 0]; goes(1); near(swim.breath, 0.75, 0.001, 'a second at the surface')
  goes(1); assert.equal(swim.breath, 1)
})
for (const fps of [20, 60, 144]) check(`at ${fps} frames a second one who has no breath left is hurt for each second of it`, () => {
  const who = swimmer(AFLOAT, fps), { is, goes } = who
  is.feet = [0, DOWN, 0]; goes(BREATH.lasts - 0.1)
  assert.equal(who.without, 0)
  goes(5.15); near(who.without, 5, 1e-6, 'five seconds without')
  is.feet = [0, AFLOAT, 0]; goes(2); near(who.without, 5, 1e-6, 'and none once up')
})
check('a pause changes nothing', () => {
  const { swim, is, goes } = swimmer(DOWN)
  goes(12)
  const { state, breath } = swim
  for (let i = 0; i < 5000; i++) assert.equal(swim.step(0, is), 0)
  assert.equal(swim.state, state); assert.equal(swim.breath, breath)
})
for (const why of ['seat', 'death', 'teleport', 'carried']) check(`${why} ends it from every state`, () => {
  for (const [state, y, climbs] of [['surface', AFLOAT, false], ['under', DOWN, false], ['climbingOut', DOWN, true]]) {
    const { swim, is, goes } = swimmer(DOWN)
    goes(9); Object.assign(is, { feet: [0, y, 0], climbs }); goes(1 / 60)
    assert.equal(swim.state, state)
    const { breath } = swim
    swim.leave(why)
    assert.equal(swim.state, 'dry'); assert.equal(swim.wet, false); assert.equal(swim.breath, why === 'carried' ? breath : 1)
  }
})
check('one put elsewhere has their breath again and is dry there', () => {
  const { swim, is, goes } = swimmer(DOWN)
  goes(20); is.feet = [900, 40, 0]; is.off = false
  swim.step(1 / 60, is)
  assert.equal(swim.state, 'dry'); assert.equal(swim.breath, 1)
})
check('drowning hurts by 10 a second, kills, and says so', () => {
  const deaths = [], health = new PlayerHealth((d) => deaths.push(d), () => false), who = swimmer(DOWN), at = { x: 3, z: 4 }
  while (who.swim.breath > 0) who.goes(1 / 60)
  const died = (() => { for (let i = 1; i <= 60 * 20; i++) { who.swim.felt(1 / 60, 0, true); const s = who.swim.step(1 / 60, who.is); if (s) health.damage({ kind: 'drowning', seconds: s }, at); health.step(1 / 60); if (health.health === 0) return i / 60 } })()
  near(died, 10, 0.1, 'seconds from the last breath')
  assert.deepEqual(deaths, [{ cause: 'drowning', from: at }])
  assert.equal(health.damage({ kind: 'drowning', seconds: 0 }, at), false)
})

// A real body, told by hand where it is.
const ID = 7, COM = [2, 7, 1.5], LEG = 6 * 0.6 - 0.5
const inSea = () => {
  const held = new Set(), from = [], sent = [], is = { feet: [1000, DOWN, 1000], on: 0, dead: false, drowned: [] }
  let modes = null
  const me = person({ send: (a) => sent.push(a), wake() {}, own: false, kind: () => 0, input: { held: (k) => held.has(k), turn: () => [0, 0], stick: [0, 0], push: (m) => { modes = m; return () => {} } }, hud: {}, pose: { x: 100, y: -1, z: 100, yaw: 0, pitch: 0 }, folk: { from }, seed: 1, dead: () => is.dead })
  me.onDrown = (seconds, at) => is.drowned.push([seconds, at])
  const born = () => { const { told } = createToldScratch(); told.figures.push({ id: ID, com: COM }); me.heard({ figure: ID, bodies: 1 }, told) }
  const frame = (seconds = 1 / 60) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      const { told } = createToldScratch(), [x, y, z] = is.feet
      told.moves.push({ id: ID, pos: [x, y + COM[1] + LEG, z], rot: [0, 0, 0, 1] })
      told.live.push({ id: ID, speed: 0, feet: is.on, touches: 0, go: 0, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
      me.heard({ step: true, steps: 2, simDt: 1 / 60, bodies: 1 }, told)
      me.frame(1 / 60)
    }
    return from[0](null, 0)[0]
  }
  me.walk(true); born(); frame(0.6)
  return { me, is, held, sent, frame, born, press: (code) => modes.key(code, {}) }
}
check('breath is the same after a pause as before it', () => {
  const { me, frame } = inSea()
  frame(10)
  const { breath, state } = me.swim
  assert.equal(state, 'under'); assert.ok(breath < 0.7)
  // (While it is paused the page asks for no frame, or for one of no time. The wall clock goes on.)
  const until = performance.now() + 60
  while (performance.now() < until) me.frame(0)
  assert.equal(me.swim.breath, breath); assert.equal(me.swim.state, state)
  frame(); near(me.swim.breath, breath - 1 / 60 / BREATH.lasts, 1e-6, 'and goes on from there')
})
check('it is told when it drowns, and no more once it is dead', () => {
  const { me, is, frame } = inSea()
  frame(BREATH.lasts + 2)
  assert.ok(is.drowned.length >= 3 && is.drowned.length <= 5, `${is.drowned.length} times`)
  near(is.drowned[0][1][1], DOWN, 0.01, 'where')
  is.dead = true; const told = is.drowned.length
  frame(5)
  assert.equal(me.swim.state, 'dry'); assert.equal(is.drowned.length, told)
})
check('its weapon is away for as long as it is in the sea', () => {
  const { me, is, frame } = inSea(), weapon = { model: {}, strafe: true, shoulder: true, anim: { tool: 'deagle' } }
  const holds = () => { me.weapon = weapon; me.scoped = true; const p = frame(); return [me.weapon, me.scoped, p?.weaponMesh, p?.weaponAnim] }
  for (const y of [DOWN, AFLOAT]) { is.feet = [1000, y, 1000]; frame(); assert.deepEqual(holds(), [null, false, undefined, undefined]) }
  is.feet = [1000, 3, 1000]; is.on = 1; frame()
  me.scoped = false; me.weapon = weapon
  assert.equal(frame().weaponMesh, weapon.model); assert.equal(me.weapon, weapon)
})
check('Space brings it up and C takes it down, and neither jumps nor opens a canopy', () => {
  const { me, held, sent, frame, press } = inSea(), rise = () => { sent.length = 0; frame(0.3); const w = sent.filter((a) => a.walk).at(-1)?.walk; assert.ok(!sent.some((a) => a.kick || a.walk?.jump)); return w?.rise }
  held.add('Space'); press('Space'); assert.equal(rise(), 1); held.clear()
  held.add('KeyC'); assert.equal(rise(), -1); assert.equal(me.crouching, false); held.clear()
  assert.equal(rise() ?? 0, 0)
  assert.equal(me.canOpenCanopy, false); assert.equal(me.canopy, false)
})
const ends = {
  'getting into a car': ({ me }) => { me.carEntryPose = { at: [1000, DOWN, 1000], yaw: 0 } },
  'sitting in it, their body gone': ({ me }) => { me.walk(false) },
  death: ({ is, frame }) => { is.dead = true; frame() },
  'being put on dry land': ({ is, frame }) => { is.feet = [5000, 40, 5000]; is.on = 1; frame() },
}
for (const [what, does] of Object.entries(ends)) check(`${what} ends the swim, with a whole breath`, () => {
  const who = inSea()
  who.frame(8); assert.equal(who.me.swim.state, 'under')
  does(who)
  assert.equal(who.me.swim.state, 'dry'); assert.equal(who.me.swim.breath, 1)
})
check('a jetpack takes it out of the sea and gives it no breath', () => {
  const { me, frame } = inSea()
  frame(8); const { breath } = me.swim
  assert.equal(me.ignite(), true); frame()
  assert.equal(me.swim.state, 'dry'); assert.equal(me.swim.breath, breath)
})

// The built core: a basin 3 m deep under the lowest ground of the generated town, as deep as the Bay, and a quay `top` over the sea.
const wasm = new WebAssembly.Module(file('page/core.wasm'))
const basin = (top, sea = true) => {
  const core = new WebAssembly.Instance(wasm, {}).exports, at = [0, 6100], ground = core.ground_at(...at)
  core.bodies_set_env(sea ? 1 : 0, 0, 0)
  const c = course({ world: { core, at, yaw: 0 } }), box = (x0, y0, z0, x1, y1, z1, kind) => c.put([[x0, y0 - ground, z0, x1, y1 - ground, z1]], kind)
  box(-60, -30, -60, 60, 190, 190, 0); box(-60, -32, -60, 60, -30, 190, 8); box(-60, -30, 60, 60, top, 190, 8)
  const states = [], takes = new Set()
  const goes = (seconds, keys = [], until = () => false) => {
    for (let i = 0; i < seconds * 60 && !until(); i++) { c.step(keys); if (states.at(-1) !== c.me.swim.state) states.push(c.me.swim.state); if (c.me.climbing) takes.add(c.me.climbing) }
    return c.me.feet.at[1]
  }
  return { c, goes, states, takes, get y() { return c.me.feet.at[1] } }
}
assert.equal(BODY[1], 14)
check('one who falls into the sea comes up, dives, and climbs a 28-cell quay', () => {
  const b = basin(28)
  near(b.goes(8), AFLOAT, 0.7, 'afloat'); assert.equal(b.c.me.swim.state, 'surface')
  near(b.goes(3, ['KeyC']), -32, 1.5, 'over the bed'); assert.equal(b.c.me.swim.state, 'under')
  assert.ok(b.goes(1.5, ['Space']) < AFLOAT + 1); b.goes(4, ['KeyW'])
  b.goes(4, ['KeyW', 'Space'], () => b.c.me.swim.state === 'dry')
  near(b.y, 28, 1, 'up on the quay'); assert.ok(b.takes.size > 0)
  b.goes(0.5)
  near(b.y, 28, 1, 'and stays there'); assert.equal(b.c.me.swim.state, 'dry')
  assert.deepEqual(b.states, ['dry', 'under', 'surface', 'under', 'surface', 'climbingOut', 'dry'])
})
check('and not a 40-cell wall', () => {
  const b = basin(40)
  b.goes(12, ['KeyW'])
  let high = -Infinity
  for (let i = 0; i < 12; i++) high = Math.max(high, b.goes(0.5, ['KeyW', 'Space']))
  assert.ok(high < AFLOAT + 1, `got to ${high}`); assert.equal(b.takes.size, 0); assert.equal(b.c.me.swim.state, 'surface')
})
check('where the core has no sea, as in a road tunnel, a jump under sea level is a jump', () => {
  const b = basin(28, false)
  b.goes(4)
  for (let i = 0; i < 3; i++) { b.goes(0.1, ['Space']); b.goes(1.2) }
  assert.deepEqual(b.states, ['dry'])
})

console.log(failed ? `swim FAILED: ${failed} of ${count}` : `swim: ${count} checks passed`)
process.exit(failed ? 1 : 0)
