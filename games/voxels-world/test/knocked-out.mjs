// Knocked out in a shared city (#2447, places/sf/main/knocked-out.ts), on a real body (page/person.ts) with a real health
// and no browser: what a blow does, how long one lies and what ends it, what the hands may do meanwhile, what everyone
// else is told, whoever flies when it happens, and a world that is lost while one lies there.
import assert from 'node:assert/strict'

const made = []
const stub = () => { const e = { firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', heard: {}, style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, prepend() {}, remove() { e.gone = true }, setAttribute() {}, removeAttribute() {}, addEventListener(name, f) { e.heard[name] = f }, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] }; made.push(e); return e }
globalThis.document = { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280; globalThis.innerHeight = 720
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { actOf } = await import('../../../engine/page/figure-told.ts')
const { DOWN, OUT } = await import('../../../engine/page/act.ts')
const { actions } = await import('../../../engine/page/actions.ts')
const { person } = await import('../../../engine/page/person.ts')
const { createToldScratch } = await import('../../../engine/page/told.ts')
const { PlayerHealth } = await import('../../../kits/combat/player-health.ts')
const { HURTS, speedFor } = await import('../../../engine/rules/shots.mjs')
const { knockedOut, OUT_FOR, STEADY, takesBlows } = await import('../places/sf/main/knocked-out.ts')

const FLOOR = 200
/** Somebody in a shared city, on their feet or flying without a body, and what became of them. */
function scene({ afoot = true } = {}) {
  const from = [], layers = [], gone = [], is = { live: true, busy: false, device: 'keyboard' }
  const pose = { x: 100, y: (FLOOR + 16.5) / 10, z: 100, yaw: 0, pitch: 0 }
  const push = (layer) => { layers.push(layer); return () => { layers.splice(layers.indexOf(layer), 1) } }
  const me = person({ send() {}, wake() {}, own: false, kind: (_x, y) => (y < FLOOR ? 8 : 0), input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push }, hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose, folk: { from } })
  me.lift = 'free'
  const stands = () => { const { told } = createToldScratch(); told.figures.push({ id: 7, com: [2, 8, 1] }); me.heard({ figure: 7, bodies: 1 }, told); const next = createToldScratch().told; next.moves.push({ id: 7, pos: [1000, FLOOR + 11.1, 1000], rot: [0, 0, 0, 1] }); me.heard({ step: true, steps: 2, simDt: 1 / 60, poseHorizon: 0.1, bodies: 1 }, next) }
  if (afoot) { me.walk(true); stands() }
  const was = made.length
  let knocked = null
  const health = new PlayerHealth((death) => knocked.begin(death), () => !is.live || is.busy)
  knocked = knockedOut({ me, controls: { push, press: (on) => { is.pressed = on }, get device() { return is.device } }, live: () => is.live, leave: () => { is.left = true }, hospital: (death) => gone.push(death), revive: (to) => health.revive(to), named: () => 'Ada', clock: () => 0, well: () => health.health > 0 })
  const [panel, line, touch] = made.slice(was)
  const blow = takesBlows({ me, live: () => is.live, busy: () => is.busy, hurt: (damage, at) => health.damage(damage, at) })
  /** Shot, till there is nothing left. */
  const shot = (cost) => blow({ by: 'me', hit: { damage: { kind: 'weapon', speed: speedFor(cost) }, from: { x: 900, z: 1000 } } })
  const goes = (seconds, dt = 0.1) => { for (let n = Math.round(seconds / dt); n > 0; n--) knocked.frame(dt) }
  const key = (code) => layers.findLast((l) => l.name === 'knocked-out')?.key(code) ?? null
  return { me, is, gone, layers, health, knocked, panel, line, touch, blow, shot, goes, key }
}

{ // A blow hurts by what it says, and moves only whom it pushes.
  const s = scene()
  s.shot(HURTS[1].costs[1]); assert.ok(Math.abs(s.health.health - (100 - HURTS[1].costs[1])) < 0.1, `${s.health.health} left`)
  assert.equal(s.me.out, false)
  s.is.live = false; s.shot(50); s.is.live = true; s.is.busy = true; s.shot(50); s.is.busy = false
  assert.ok(s.health.health > 80, 'nothing of a world that is gone, nor on the way to the hospital')
  s.blow({ by: 'me', down: 2 }); assert.equal(s.me.isDown, true, 'floored')
  s.blow({ by: 'me', down: 0 }); assert.equal(s.me.isDown, false)
}
{ // Nothing left: they lie, and are told to; the hospital has them after OUT_FOR seconds, once.
  const s = scene(); s.shot(140); s.goes(0.1)
  assert.equal(s.me.out, true); assert.equal(s.me.isDown, true); assert.equal(s.is.left, true); assert.equal(s.is.pressed, false)
  assert.equal(actOf(s.me.doings, null).f & (DOWN | OUT), DOWN | OUT)
  assert.match(s.line.textContent, /^You are down\. Hospital in 45 s · .+ to give up$/); assert.equal(s.panel.hidden, false); assert.equal(s.touch.hidden, true)
  s.blow({ by: 'me', down: 0, push: [0, 900, 0] }); s.shot(50); assert.equal(s.me.isDown, true, 'and no blow puts them on their feet sooner')
  s.goes(OUT_FOR - 0.4); assert.deepEqual(s.gone, [], `not before ${OUT_FOR} s`); assert.match(s.line.textContent, /in 1 s/)
  s.goes(0.5); assert.equal(s.gone.length, 1, `after ${OUT_FOR} s`); assert.equal(s.panel.hidden, true); assert.equal(s.me.out, true, 'they lie till the hospital has them')
  s.goes(OUT_FOR * 2); assert.equal(s.gone.length, 1, 'once'); assert.equal(s.key('KeyW'), null, 'the keys are theirs again')
  s.health.restore(); s.me.down(0); assert.equal(s.me.out, false); s.shot(140); s.goes(OUT_FOR + 1); assert.equal(s.gone.length, 2, 'and the next time as the first')
}
{ // Giving up: not by the key they were jumping with. Everything else but the menu does nothing.
  const s = scene(), jump = actions.codeOf('jump'); s.shot(140); s.goes(STEADY - 0.2)
  assert.equal(s.key(jump), true); assert.equal(s.gone.length, 0, 'a key hammered in the fight')
  for (const code of ['KeyW', 'KeyE', 'KeyF', actions.codeOf('fly')]) assert.equal(s.key(code), true, code)
  assert.equal(s.key(actions.codeOf('settings')), false)
  const layer = s.layers.findLast((l) => l.name === 'knocked-out'); for (const f of ['use', 'pointerDown', 'rightClick', 'wheel', 'zoom']) assert.equal(layer[f](), true, f)
  s.goes(0.3); s.key(jump); assert.equal(s.gone.length, 1)
  const t = scene(); t.is.device = 'touch'; t.shot(140); t.goes(2); assert.equal(t.touch.hidden, false); assert.doesNotMatch(t.line.textContent, /give up/); t.touch.heard.click(); assert.equal(t.gone.length, 1)
}
{ // The fly key lifts nobody out of it, whatever it lifts by; and whoever flew without a body falls down in one, and is told as down at once.
  for (const lift of ['free', 'jet']) { const s = scene(); s.me.lift = lift; s.shot(140); assert.equal(s.me.fly(), false); assert.equal(s.me.on, true, lift); assert.equal(s.me.jet.on, false); s.me.down(0); assert.equal(s.me.fly(), true, 'on their feet it does') }
  const s = scene({ afoot: false }); assert.equal(s.me.on, false); s.shot(140)
  assert.equal(s.me.on, true); assert.equal(s.me.out, true); assert.equal(actOf(s.me.doings, null).f & OUT, OUT)
}
{ // Somebody's help, and a world started again: up, with no hospital.
  const s = scene(); s.shot(140); s.goes(5); s.knocked.up(30); assert.equal(s.me.out, false); assert.equal(s.health.health, 30); s.goes(OUT_FOR); assert.equal(s.gone.length, 0); assert.equal(s.panel.hidden, true)
  const t = scene(); t.shot(140); t.health.restore(); t.goes(0.1); assert.equal(t.me.out, false); assert.equal(t.gone.length, 0)
}
{ // The line drops: what it says is not covered, nor a hospital sought in a world that is not there.
  const s = scene(); s.shot(140); s.goes(5); assert.equal(s.panel.hidden, false)
  s.is.live = false; s.goes(0.1); assert.equal(s.panel.hidden, true); assert.equal(s.key('KeyW'), null); s.goes(OUT_FOR * 2); assert.equal(s.gone.length, 0)
}
console.log(`knocked-out: blows, ${OUT_FOR} s on the ground, giving up, the fly key, one who flew, help and a lost line ok`)
