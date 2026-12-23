// Where the jetpack is found (#2451), with no page drawn: the case stands on the balcony of the bridge that ships, the pack
// is offered to who stands by it and to nobody else, taking it keeps it, and Mack speaks of it in his own time; and what
// its jets throw off the Bay. That one
// can walk up to it in the built city, and fly off with it, is in `sf-jetpack-find.mjs`.
//
//   node games/voxels-world/test/jetpack-find.mjs
import assert from 'node:assert/strict'
import { spanLightsOf } from '../../../engine/page/march/span-light.ts'
import { place } from '../../../engine/runtime/utm.ts'
import { at, core, hero, line } from './lib/jetpack-case.mjs'
const { jetpackFindFeature: find, casePlace, jetpackCaseAt, strobe, CASE, HINT_AFTER, PIN_AFTER } = await import('../places/sf/features/jetpack-find.ts')
const { hunt, jetpackFound, liftOf } = await import('../places/sf/jetpack-kept.ts')
const { save } = await import('../../../engine/page/save.ts')
const { emptyFrame } = await import('../../../engine/page/feature-registry.ts')

const failures = []
const check = async (what, fn) => { try { await fn(); console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}: ${e.message}`) } }

const DT = 1 / 30, V3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/** The game round it, and the player `far` cells before the case. */
const start = (over = {}) => {
  const it = { cues: [], notices: [], letters: [], routes: [], told: [], worn: 0, clicks: 0, puffs: 0, busy: false, working: false, modes: [], frame: emptyFrame() }
  const me = it.me = { on: true, feet: { at: [0, 0, 0] }, lift: null, jet: { on: false } }
  const input = it.input = { device: 'keys', push: (mode) => { it.modes.push(mode); return () => { it.modes.splice(it.modes.indexOf(mode), 1) } } }
  find.init({
    place: at, me, input, wear: () => { it.worn++ }, busy: () => it.busy, working: () => it.working, click: () => { it.clicks++ },
    hud: { cue: (text, where, tap) => { const c = { text, where, tap, remove: () => { it.cues.splice(it.cues.indexOf(c), 1) } }; it.cues.push(c); return c }, notice: (text) => { it.notices.push(text) } },
    smoke: { steam: () => { it.puffs++ } }, write: (text, open) => it.letters.push({ text, open }), route: (to) => it.routes.push(to), told: (what) => it.told.push(what), ...over,
  })
  it.stand = (far, seconds = 0.1, high = 0) => {
    me.feet.at = [at.at[0] + at.front[0] * far, at.at[1] + high, at.at[2] + at.front[1] * far]
    it.frame.eye[0] = me.feet.at[0]; it.frame.eye[1] = me.feet.at[1] + 17; it.frame.eye[2] = me.feet.at[2]
    for (let t = 0; t < seconds; t += DT) find.onTick(DT, it.frame)
    return it.cues.length
  }
  it.press = (code = 'KeyE', e = { repeat: false }) => it.modes.some((m) => m.key(code, e))
  return it
}
const forget = () => { for (const k of ['village.sf.jetpack', 'village.sf.jetpack.hunt']) save.prefs.removeItem(k) }

await check('the case stands on the north tower\'s balcony, on the bay side, clear of the leg and inside the rail', () => {
  const c = place(...hero.at), to = place(...hero.toward), long = Math.hypot(to.x - c.x, to.z - c.z), ax = (to.x - c.x) / long, az = (to.z - c.z) / long
  const dx = (at.at[0] - c.x) / 10, dz = (at.at[2] - c.z) / 10, u = dx * ax + dz * az, w = dz * ax - dx * az
  // (Its first two red lights are the towers' own. A balcony is 10.6 m either way of a tower and 20.6 m out: bridge.rs.)
  const tower = Math.max(...spanLightsOf(core, 2).red.at.slice(0, 2).map(([along]) => along)), half = 10.6, out = 20.6
  assert.ok(Math.abs(u - (tower - CASE.back)) < 0.1 && Math.abs(w - CASE.out) < 0.1, `${u.toFixed(1)} m along, ${w.toFixed(1)} m out`)
  assert.ok(tower - u < half - 0.5 && w + 0.4 < out, `on the balcony, ${half} m either way and ${out} m out`)
  // Its back is 0.2 m behind its middle and the leg 7.3 m deep: a little off it, and the straps within.
  assert.ok(tower - u - 0.2 > 7.3 && tower - u - 0.2 < 7.45, 'its back to the leg')
  assert.ok(at.at[0] > c.x + ax * u * 10, 'the bay is east of the bridge')
  assert.ok(at.front[1] > 0.9, 'it faces who comes from the city')
  assert.ok(Math.abs(at.at[1] / 10 - line(2, u, 1)) < 0.01 && at.at[1] > 600, `it stands on the walkway, ${(at.at[1] / 10).toFixed(1)} m up`)
})
await check('who stands by it is offered the pack, by one cue', () => {
  forget(); const it = start()
  assert.equal(it.stand(60), 0)
  assert.equal(it.stand(12, 1), 1)
  assert.match(it.cues[0].text, /Take the jetpack/)
  assert.equal(it.stand(12, 0.1, -60), 0, 'not from the water under it')
  it.stand(12); it.busy = true
  assert.equal(it.stand(12), 0, 'nor in a call')
  it.busy = false; it.me.on = false
  assert.equal(it.stand(12), 0, 'nor without a body')
})
await check('taking it keeps it for good, puts it on and says how to light it', () => {
  forget(); const it = start()
  assert.equal(liftOf(new URLSearchParams()), null, 'before that nothing flies')
  it.stand(12)
  assert.equal(it.press('KeyW'), false)
  assert.equal(it.press('KeyE', { repeat: true }), false, 'a key held down from before does not take it')
  assert.equal(it.press(), true)
  assert.deepEqual([it.worn, it.clicks, it.me.lift, find.there], [1, 1, 'jet', false])
  assert.ok(jetpackFound() && liftOf(new URLSearchParams()) === 'jet', 'the save has it')
  assert.match(it.notices.at(-1), /yours to keep.*B/)
  assert.equal(it.stand(12), 0, 'it is not offered twice')
  assert.equal(it.press(), false)
  it.me.jet.on = true; it.stand(12)
  assert.match(it.notices.at(-1), /W flies/)
  const said = it.notices.length
  it.me.jet.on = false; it.stand(12); it.me.jet.on = true; it.stand(12)
  assert.equal(it.notices.length, said, 'its keys are said once')
  const again = start()
  assert.equal(again.stand(12), 0)
  assert.equal(find.there, false, 'the next visit finds the case empty')
})
await check('the case, the lamp and the pack are drawn near by, and only the lamp\'s flashes far off', () => {
  forget(); const it = start()
  it.stand(30)
  assert.equal(find.mounts().length, 14)
  // The pack is upright in the case, its back to who looks into it.
  const pack = find.mounts().find((m) => m.weaponMesh.part === 'NozzleL'), body = find.mounts().find((m) => m.weaponMesh.part === 'Body' && m.weaponMesh.glbUrl.includes('case'))
  assert.ok(V3([...body.handR.slice(9)], at.at) < 0.01)
  const mid = [0, 1, 2].map((a) => pack.handR[9 + a] + pack.handR[a] * -1.55 + pack.handR[3 + a] * 2.52 + pack.handR[6 + a] * 2.62)
  assert.ok(Math.abs(mid[1] - at.at[1] - 2.38) < 0.1 && Math.hypot(mid[0] - at.at[0], mid[2] - at.at[2]) < 2, `a nozzle is in the case: ${mid.map((v, i) => (v - at.at[i]).toFixed(1))}`)
  const seen = new Set(), wide = []
  for (let i = 0; i < 200; i++) { it.stand(6000, DT); const m = find.mounts(); seen.add(m.length); for (const l of m) wide.push(Math.hypot(...l.handR.slice(0, 3))) }
  assert.deepEqual([...seen].sort(), [0, 1])
  assert.ok(wide.every((w) => w * 0.056 / 600 > 0.0035 && w * 0.056 / 600 < 0.0045), `the lens is about three pixels wide there: ${(wide[0] * 0.056).toFixed(2)} m`)
  it.stand(20_000)
  assert.equal(find.mounts().length, 0)
  it.stand(12); it.press(); it.stand(30)
  assert.equal(find.mounts().length, 2, 'taken, the case stands empty')
  for (let i = 0; i < 100; i++) { it.stand(30, DT); assert.ok(find.mounts()[1].weaponMesh.glow < 1, 'and its lamp is out') }
})
await check('the strobe flashes less than three times a second', () => {
  let flashes = 0, was = 0
  for (let t = 0; t < 10; t += 0.005) { const now = strobe(t); if (now && !was) flashes++; was = now }
  assert.ok(flashes >= 10 && flashes < 30, `${flashes} in ten seconds`)
})
await check(`Mack mentions it after ${HINT_AFTER} minutes of play and sends its place after ${PIN_AFTER}, over as many visits as it takes`, () => {
  forget(); let it = start()
  const play = (minutes) => { for (let t = 0; t < minutes * 60; t += 1) find.onTick(1, it.frame) }
  it.working = true; play(HINT_AFTER * 3)
  assert.equal(it.letters.length, 0, 'not in the middle of a job')
  it.working = false; play(HINT_AFTER - 1)
  assert.equal(it.letters.length, 0)
  play(2)
  assert.equal(it.letters.length, 1)
  assert.match(it.letters[0].text, /north tower/)
  assert.equal(it.routes.length, 0)
  play(30); it = start()
  assert.ok(hunt().minutes > 40, `the visit before is counted: ${hunt().minutes}`)
  play(PIN_AFTER)
  assert.equal(it.letters.length, 1, 'the hint is not said again')
  assert.ok(Math.hypot(it.routes[0].x * 10 - at.at[0], it.routes[0].z * 10 - at.at[2]) < 1)
  play(PIN_AFTER * 2)
  assert.equal(it.letters.length, 1)
  assert.deepEqual(it.told, ['pin'])
})
await check('who has it hears nothing of it', () => {
  forget(); const it = start()
  it.stand(12); it.press()
  for (let t = 0; t < PIN_AFTER * 120; t++) find.onTick(1, it.frame)
  assert.equal(it.letters.length, 0)
})
await check('a save that cannot be read is one without it', () => {
  save.prefs.setItem('village.sf.jetpack.hunt', '{"minutes":"x","told":7'); assert.deepEqual(hunt(), { minutes: 0, told: 0 })
  save.prefs.setItem('village.sf.jetpack.hunt', '{"minutes":-4,"told":7}'); assert.deepEqual(hunt(), { minutes: 0, told: 0 })
})
await check('a world without the bridge has no case', async () => assert.equal(await jetpackCaseAt(line), null))
find.destroy()

/** A second of the jetpack over the Bay (or the ground), `up` cells high at `speed` cells a second to the north, and the drops it throws, from where the wearer is. */
const { jetpackFeature: pack } = await import('../places/sf/features/jetpack.ts')
const over = ({ up = 30, speed = 570, dt = 1 / 60, ground = () => null }) => {
  const drops = [], at = [5000, up, 9000], me = { on: true, feet: { at }, chest: null, carEntryPose: null, emoting: null, onJet: null, jet: { on: true, velocity: [0, 0, -speed], speed, cruising: 1, boosting: 0, bank: 0, throttle: 1, stalled: 0, charge: 1 } }
  pack.init({ me, ears: () => null, smoke: { steam() {}, dust() {} }, spray: () => ({ emitRaw(...d) { drops.push({ right: d[0] - at[0], high: d[1], ahead: at[2] - d[2], out: d[3], up: d[4], along: -d[5], life: d[6], buoyancy: d[11], drag: d[12], alpha: d[13] }); return true } }), day: () => 1, wakes: () => null, ground, hurt() {}, setFlightLens() {}, still: () => false })
  for (let t = 0; t < 1 - 1e-6; t += dt) { at[2] -= speed * dt; pack.onTick(dt, emptyFrame()) }
  pack.destroy()
  return drops
}
/**
 * How many of a hundred drops are in the picture for a frame or more: each is flown as gpu-particles.ts flies spray, before
 * the eye that follows the wearer (`behind` and `over` them in cells, its half height's tangent `half`), as wide as 16 to 9.
 */
const seen = (drops, { up = 30, speed, behind, over, half }) => drops.filter((d) => {
  let { right, high, ahead, out, up: rise, along } = d
  for (let t = 0; t < d.life * 0.7; t += 1 / 60) {
    const before = ahead + behind, slow = Math.exp(-d.drag / 60)
    if (before > 5 && Math.abs(high - up - over) < before * half && Math.abs(right) < before * half * 16 / 9) return true
    out *= slow; along *= slow; rise = rise * slow + (d.buoyancy - 98 * 0.55) / 60
    right += out / 60; high += rise / 60; ahead += (along - speed) / 60
  }
  return false
}).length / drops.length * 100
await check('low over the Bay at speed it throws a sheet to each side, from beside the wearer and before them', () => {
  const drops = over({}), right = drops.filter((d) => d.right > 0)
  assert.ok(drops.length > 350 && drops.length < 700, `${drops.length} drops in a second`)
  assert.ok(Math.abs(right.length / drops.length - 0.5) < 0.05, 'as much to the right as to the left')
  // (The eye is behind and as fast: what is thrown from behind them is never in the picture.)
  assert.ok(drops.every((d) => d.ahead >= 0 && d.ahead <= 60), 'none from behind')
  assert.ok(drops.every((d) => d.right * d.out > 0 && d.up > 0 && d.alpha > 0.08), 'outwards and up, and to be seen')
})
// (Three metres up, the picture's lower edge meets the water four metres before the wearer: spray that stayed low was thrown and never seen.)
await check('and what it throws is in the picture, not under its lower edge', () => {
  const cruise = seen(over({}), { speed: 570, behind: 85, over: 23, half: 0.4 }), boost = seen(over({ speed: 780 }), { speed: 780, behind: 85, over: 23, half: 0.4 }), still = seen(over({ speed: 0 }), { speed: 0, behind: 46, over: 18, half: 0.222 })
  assert.ok(cruise > 25 && boost > 20, `${cruise.toFixed(0)}% at cruise, ${boost.toFixed(0)}% boosting`); assert.ok(still > 8, `${still.toFixed(0)}% hovering`)
  console.log(`       ${cruise.toFixed(0)}% of the drops at cruise, ${boost.toFixed(0)}% boosting, ${still.toFixed(0)}% hovering`)
})
await check('as much of it at 30 frames a second as at 144, and more to the second the faster', () => {
  const [a, b, fast] = [over({ dt: 1 / 30 }), over({ dt: 1 / 144 }), over({ speed: 780 })].map((d) => d.length)
  assert.ok(Math.abs(a / b - 1) < 0.05, `${a} and ${b}`); assert.ok(fast > b * 1.25, `${fast} boosting`)
})
await check('hovering over the water it blows a ring of mist all round', () => {
  const drops = over({ speed: 0 })
  for (const [r, a] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) assert.ok(drops.filter((d) => d.right * r > 0 && d.ahead * a > 0).length > 4, `${r} ${a}: of ${drops.length}`)
})
await check('higher up, and over the ground, it throws none', () => { assert.equal(over({ up: 90 }).length, 0); assert.equal(over({ ground: () => 0 }).length, 0) })

console.log(failures.length ? `jetpack-find: ${failures.length} FAILED` : 'jetpack-find: ok')
if (failures.length) process.exit(1)
