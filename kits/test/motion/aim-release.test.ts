// The end of an aim (#3183): the gun comes down 0.45 s after a shot, the mover turns the body to where it goes a frame later, and the picture
// comes round to that over a few frames. Nothing else of it may differ from the same run without the turn (`still`): not the path, not the
// pose, not a round. Each run is set beside that one frame by frame, and held to what is true of an aim and a round by itself.
import assert from 'node:assert/strict'
import test from 'node:test'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import { deg, drawnYaw, playing, wrap, type Gun, type Playing, type V3 } from './aim-release.ts'
import { FLOOR, START } from './course.mjs'
import type { Step } from './armed.ts'

const GUNS: Gun[] = ['sixSeven', 'ak47', 'mac10'], RATES = [30, 60, 120] as const, ASIDE = ['KeyD'], ON = ['KeyW']
/** Posts in front of them, a step apart and lower than an aimed gun's line to the far wall: a round from a hand's breadth further on meets another one. */
const cover = (o: readonly number[], d: readonly number[], most: number) => {
  const near = START[1] - 14, far = START[1] - 220
  for (const [z, post] of [[near, true], [far, false]] as const) {
    const t = (z - o[2]) / d[2]
    if (!(t > 0 && t <= most)) continue
    const pos = [0, 1, 2].map((k) => o[k] + d[k] * t)
    if (!post || pos[1] < FLOOR + 30 && ((pos[0] % 3) + 3) % 3 < 1.5) return { pos, normal: [0, 0, 1], dist: t, hard: true }
  }
  return null
}
/** What is done in the frames after the gun came down (`k` 0 is the last picture with it up). */
type Does = (a: Playing, k: number, keys: string[]) => string[]
const nothing: Does = (_, __, keys) => keys
type Seen = { k: number; s: { yaw: number; facing: number; model: number[]; joints: Float32Array; hand: number[]; drawn: number[]; chest: number[]; at: number[]; way: number }; raised: boolean; eye: number }
/** One shot on the run, and `does` from when the gun comes down: every picture from the shot on, and every round. */
async function run(tool: Gun, fps: number, still: boolean, does: Does = nothing, { keys = ASIDE, held = false, car = false, seconds = 0.5 } = {}) {
  const a = await playing(tool, fps, { still, cover, car })
  // (Into the car they are still on the run as the gun comes down. Stopped by it, the mover turns them along it only later: not this turn.)
  a.run(car ? 2 : 1.6, keys)
  a.press(true)
  a.step(keys)
  if (!held) a.press(false)
  const seen: Seen[] = []
  const see = (s: Step, k: number) => { const { inst, p } = s, t = a.trace.at(-1)!; seen.push({ k, raised: t.raised, eye: a.pose.yaw, s: { yaw: drawnYaw(s), facing: inst.facing, model: [...inst.model], joints: inst.currJoints.slice(), hand: [...p.handR!], drawn: [...(p.handDrawn ?? p.handR!)], chest: [...p.chest!], at: [...p.at], way: p.yaw } }) }
  let k = -1e9
  for (let i = 0; i < 3 * fps; i++) {
    const now = k >= 0 ? does(a, k, keys) : keys
    see(a.step(now), Math.max(k, -1))
    if (held && k < 0 && a.rounds.length >= 3) { held = false; a.press(false) }
    if (k >= 0) k++
    else if (!a.trace.at(-1)!.raised) k = 1
    if (k > seconds * fps) break
  }
  assert.ok(k > 0, 'the gun comes down')
  return { a, seen, rounds: a.rounds }
}
type Run = Awaited<ReturnType<typeof run>>
const turned = (x: Run, main: Run) => x.seen.map((f, i) => wrap(f.s.yaw - main.seen[i].s.yaw))
const close = (a: ArrayLike<number>, b: ArrayLike<number>, by: number) => { for (let i = 0; i < a.length; i++) if (!(Math.abs(a[i] - b[i]) <= by)) return false; return a.length === b.length }
/** The same but for the turn of the picture: body, gun and pack turned as one about where they stand, none of it while the gun is up. */
function same(x: Run, main: Run, what: string) {
  assert.equal(x.seen.length, main.seen.length, what)
  assert.deepEqual(x.rounds, main.rounds, `${what}: every round leaves and meets what it did`)
  x.seen.forEach(({ s, raised }, i) => {
    const m = main.seen[i].s, by = wrap(s.yaw - m.yaw), c = Math.cos(by), n = Math.sin(by), here = `${what}, frame ${i}`
    assert.deepEqual([s.at, s.way, s.facing, s.hand], [m.at, m.way, m.facing, m.hand], `${here}: the path, the way they face and the hand a round leaves from`)
    assert.ok(close(s.joints, m.joints, 0), `${here}: the pose`)
    if (raised) assert.ok(close(s.model, m.model, 0) && close(s.drawn, m.drawn, 0), `${here}: with the gun up it is drawn where it is`)
    const turn = (h: number[]) => [0, 3, 6, 9].flatMap((o) => { const ox = o === 9 ? s.at[0] : 0, oz = o === 9 ? s.at[2] : 0, u = h[o] - ox, v = h[o + 2] - oz; return [ox + u * c - v * n, h[o + 1], oz + u * n + v * c] })
    assert.ok(close(turn(m.drawn), s.drawn, 1e-3), `${here}: the gun turns with the body`)
    assert.ok(close(turn(m.chest), s.chest, 1e-3), `${here}: and so does what is on its back`)
  })
}
/** What is true of any aim and any round, whatever they are compared with. */
function sound({ seen, rounds }: Run, tool: Gun, fps: number, what: string) {
  let up = 0
  seen.forEach(({ s, raised, eye }, i) => {
    up = raised ? up + 1 : 0
    const gun = [s.drawn[3], s.drawn[4], s.drawn[5]].map((v) => -v), off = Math.acos(Math.min(1, (gun[0] * Math.sin(eye) - gun[2] * Math.cos(eye)) / Math.hypot(...gun)))
    if (up / fps > 0.1) assert.ok(off < 0.2, `${what}, frame ${i}: the gun is ${deg(off).toFixed(0)} degrees off the aim`)
    if (up / fps > 0.25) assert.ok(Math.abs(wrap(s.yaw - eye)) < 0.1, `${what}, frame ${i}: the body is drawn ${deg(wrap(s.yaw - eye)).toFixed(0)} degrees from the aim`)
  })
  const m = WEAPON_MESHES[tool].muzzle!, first = seen[0]
  for (const r of rounds.slice(1)) {
    // (Out of the barrel of the hand in the picture before it: the one pressed or held against.)
    const from = seen.filter((f) => { const h = f.s.hand; return [0, 1, 2].every((k) => Math.abs(h[9 + k] + h[k] * m[0] + h[3 + k] * m[1] + h[6 + k] * m[2] - r.from[k]) < 1e-3 || Math.abs(h[9 + k] - r.from[k]) < 1e-3) })
    assert.ok(from.length > 0, `${what}: a round leaves the muzzle of the hand, or the grip behind cover (${r.from.map((v) => v.toFixed(1))})`)
  }
  assert.ok(first && rounds.length > 0)
}
/** The most of a turn that is drawn in one frame at 14 a second (`TURN_RATE`), and a little for the body's own. */
const share = (by: number, fps: number) => by * (1 - Math.exp(-14 / fps)) + 0.03

for (const [name, how] of [['jogging sideways', {}], ['running into a parked car', { keys: ON, car: true }]] as const) for (const tool of GUNS) for (const fps of RATES) test(`${name}, ${tool}, ${fps} Hz: the aim runs out and the body comes round, not in one picture`, async (t) => {
  const x = await run(tool, fps, false, nothing, how), main = await run(tool, fps, true, nothing, how)
  const steps = (r: Run) => r.seen.slice(1).map((f, i) => Math.abs(wrap(f.s.yaw - r.seen[i].s.yaw))).map((v, i) => r.seen[i + 1].k >= 0 || i > 0.35 * fps ? v : 0)
  const a = steps(x), b = steps(main), jump = b.indexOf(Math.max(...b)), there = x.seen.findIndex((f, i) => i > jump && Math.abs(wrap(f.s.yaw - main.seen[i].s.yaw)) < 0.157) - jump - 1
  t.diagnostic(`most in one frame ${deg(Math.max(...b)).toFixed(0)} -> ${deg(Math.max(...a)).toFixed(0)}; begins in the frame it did (${a.findIndex((v) => v > 0.05) === jump}); within 9 degrees ${there} frames later`)
  assert.ok(Math.max(...b) > 1.4, 'without the turn it is a quarter turn in one picture')
  assert.ok(Math.max(...a) <= share(Math.PI / 2, fps), `${deg(Math.max(...a)).toFixed(0)} degrees in one picture`)
  assert.equal(a.findIndex((v) => v > 0.05), jump, 'it begins in the frame it did')
  assert.ok(there / fps <= 0.2, `there within a fifth of a second (${there} frames)`)
  same(x, main, name); sound(x, tool, fps, name)
})

/** At so many seconds after the gun came down: in the frame it turns, and in the middle of the turn. */
const WHEN = (fps: number) => [1, 2, Math.round(0.05 * fps) + 1, Math.round(0.1 * fps) + 1]
const DURING: Record<string, (k: number, fps: number) => Does> = {
  'a shot': (at) => (a, k, keys) => { if (k === at) a.press(true); if (k === at + 1) a.press(false); return keys },
  'a burst': (at) => (a, k, keys) => { if (k === at) a.press(true); return keys },
  'the aim again': (at) => (a, k, keys) => { if (k === at) a.aim(true); return keys },
  'another way': (at) => (_, k, keys) => k >= at ? ['KeyA'] : keys,
  'a stop': (at) => (_, k, keys) => k >= at ? [] : keys,
}
for (const [name, make] of Object.entries(DURING)) test(`${name} while it turns back: as it was without the turn`, async () => {
  for (const tool of GUNS) for (const fps of RATES) for (const at of WHEN(fps)) {
    const what = `${name}, ${tool}, ${fps} Hz, ${at} frames on`, does = make(at, fps), x = await run(tool, fps, false, does), main = await run(tool, fps, true, does)
    same(x, main, what); sound(x, tool, fps, what)
    const by = turned(x, main)
    assert.ok(at === 1 || by.some((v) => Math.abs(v) > 0.3), `${what}: there is a turn for it to fall into`)
    if (name === 'a shot' || name === 'a burst') {
      assert.ok(x.rounds.length >= (name === 'a burst' && tool !== 'sixSeven' ? 3 : 2), `${what}: ${x.rounds.length} rounds`)
      assert.ok(x.rounds.every((r) => r.met), `${what}: every round meets something`)
    }
  }
})

test('a burst held till it ends before the gun comes down leaves as it did', async () => {
  let near = 0, far = 0
  for (const tool of ['ak47', 'mac10'] as Gun[]) for (const fps of RATES) {
    const x = await run(tool, fps, false, nothing, { held: true }), main = await run(tool, fps, true, nothing, { held: true })
    assert.ok(x.rounds.length >= 3)
    same(x, main, `${tool} ${fps} Hz`); sound(x, tool, fps, `${tool} ${fps} Hz`)
    for (const r of x.rounds) if (r.met![2] > START[1] - 20) near++; else far++
  }
  assert.ok(near > 0 && far > 0, `some rounds meet the cover and some clear it (${near}, ${far})`)
})

test('what the eye turns is on the body in the same frame, also in the one in which the turn begins', async () => {
  for (const tool of GUNS) for (const fps of RATES) for (const plain of [turned(await run(tool, fps, false), await run(tool, fps, true))]) for (const at of WHEN(fps)) for (const flick of [-0.6, 1.2]) {
    const does: Does = (a, k, keys) => { if (k === at) a.pose.yaw += flick; return keys }
    const x = await run(tool, fps, false, does), main = await run(tool, fps, true, does)
    same(x, main, 'a flick')
    turned(x, main).forEach((v, i) => assert.ok(Math.abs(wrap(v - plain[i])) < 1e-4, `${tool} ${fps} Hz, ${flick} rad ${at} frames on: frame ${i} is ${deg(wrap(v - plain[i])).toFixed(1)} degrees further from where it is`))
  }
})

test('going the way they look there is no turn, whatever the eye does as the gun comes down', async () => {
  for (const tool of GUNS) for (const fps of RATES) for (const at of [0, 1, 2]) {
    const does: Does = (a, k, keys) => { if (k === at || at === 0 && k === 1) a.pose.yaw += 0.7; return keys }
    const x = await run(tool, fps, false, does, { keys: ON }), main = await run(tool, fps, true, does, { keys: ON })
    same(x, main, 'straight on')
    turned(x, main).forEach((v, i) => assert.ok(Math.abs(v) < 1e-4, `${tool} ${fps} Hz: frame ${i} lags ${deg(v).toFixed(1)} degrees`))
  }
})
