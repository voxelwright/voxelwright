// #2969. What is told of a powered run (`Person.barge`), only with `?rupture=1`: what is ahead of them and what they have broken. And that
// nothing is drawn by it. The real controller, core and strike tool, over walls across a street.
import assert from 'node:assert/strict'
import test from 'node:test'
import { wayAhead } from '../places/sf/main/local-strike.ts'
import { SPRINT, street, type Seen } from './lib/powered-street.ts'

const near = (a: number, b: number, by: number, what: string) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`)

/** Every frame of an approach has both, and each is less than the last by the way gone. */
function comesTo(frames: readonly Seen[], wall: number, broke: number) {
  assert.ok(frames.length > 2)
  frames.forEach(({ ahead, barge }, i) => {
    assert.ok(barge && barge.gap !== null && barge.reach !== null, `at ${ahead}: ${JSON.stringify(barge)}`)
    near(barge.gap, wall - ahead, 0.01, 'from the feet as they are drawn to the face')
    assert.ok(barge.reach >= 0 && barge.reach <= 0.4)
    assert.equal(barge.broke, broke)
    if (i) assert.ok(barge.reach <= frames[i - 1].barge!.reach!, 'always nearer')
  })
}

test('a whole run past two walls: what is ahead, the break, and after', t => {
  const s = street(t, [['plaster', 130, 2], ['glass', 200, 2]])
  s.until(n => n.ahead > 260)
  const from = s.seen.findIndex(n => n.barge), told = s.seen.slice(from)
  assert.ok(from > 20 && told.every(n => n.barge?.run === 1), 'one run, told of from its first frame to the last')
  const hits = told.flatMap((n, i) => n.smashed ? [i] : [])
  assert.equal(hits.length, 2)
  for (const [k, wall] of [130, 200].entries()) {
    const hit = hits[k], first = told.findIndex((n, i) => i > (hits[k - 1] ?? -1) && n.barge!.reach !== null)
    assert.ok(told.slice(k ? hits[k - 1] + 1 : 0, first).every(n => n.barge!.gap === null), 'nothing ahead in a clear street')
    comesTo(told.slice(first, hit + 1), wall, k)
    near(told[first].barge!.reach!, 0.4, 0.02, 'known from 0.4 s away')
    near(told[first + 6].barge!.reach!, told[first].barge!.reach! - 0.1, 0.002, 'seconds at the speed they go')
    assert.equal(told[hit].barge!.reach, 0, 'against it, and it has not given yet')
    // The answer that says it is broken is heard after that frame: the next one shows it.
    for (let i = 1; i < 12; i++) {
      const { broke, since, reach, gap } = told[hit + i].barge!
      assert.deepEqual({ broke, reach, gap }, { broke: k + 1, reach: null, gap: null })
      near(since!, (i - 1) / 60, 1e-9, 'seconds since')
    }
  }
  assert.ok(told.slice(0, hits[0] + 1).every(n => n.barge!.since === null), 'never, before the first')
  assert.ok(s.look.most < 420, `looked at ${s.look.most} cells in a frame`)
})

test('steel is ahead like anything else, and is never said to break', t => {
  const s = street(t, [['steel', 130, 2]])
  s.until(n => n.barge?.reach != null)
  const first = s.seen.length - 1
  s.until(n => n.barge?.reach == null)
  comesTo(s.seen.slice(first, -1), 130, 0)
  for (let i = 0; i < 60; i++) {
    const { barge, speed } = s.go()
    assert.ok(barge, 'they hold on')
    if (i > 5) assert.ok(speed < 5, 'and it stands')
    assert.equal(barge.reach, null, 'who stands has no time to it')
    near(barge.gap!, 2, 0.2, 'the front of the body is against it')
    assert.deepEqual([barge.broke, barge.since], [0, null])
  }
})

test('what ends the run ends it at once, before the next frame and in it', t => {
  const ends: [string, (s: ReturnType<typeof street>) => void][] = [
    ['release', s => { s.controls.press!(false) }],
    ['cancel', s => { s.tool.cancel() }],
    ['a reset of the world', s => { s.game.resetting = true }],
    ['the mover forgets them', s => { s.tool.reset() }],
    ['another tool', s => { s.tool.pick(false) }],
    ['arrest', s => { s.police.setWantedLevel(1, [0, 0, 0]); assert.ok(s.police.surrender({ x: 0, z: 0 })) }],
    ['death', s => { assert.ok(s.health.damage({ kind: 'police', amount: 1000 }, { x: 0, z: 0 })) }],
    ['a trip', s => { s.game.visiting = 1 }],
    ['into a car', s => { s.me.carEntryPose = { at: [...s.me.feet!.at], yaw: 0, walking: 0, running: 0, pace: 0, stride: 0 } as unknown as typeof s.me.carEntryPose }],
    // (As the core tells of a body that holds on to a wall: turned, in its own answer.)
    ['clinging to a wall', s => { const f = s.me.feet!; Object.defineProperty(s.me, 'feet', { configurable: true, get: () => ({ ...f, frame: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }) }) }],
    ['no longer on foot', s => { s.me.walk(false) }],
  ]
  for (const [name, end] of ends) {
    const s = street(t, [['plaster', 130, 2]])
    s.until(n => (n.barge?.reach ?? 1) < 0.2)
    assert.ok(s.me.barge, name)
    end(s)
    assert.equal(s.me.barge, undefined, `${name}: gone with it`)
    if (name === 'no longer on foot') continue
    for (let i = 0; i < 5; i++) assert.equal(s.go().barge, undefined, `${name}: and not back`)
  }
})

test('a jump ends it in the frame it is asked in, and a fall once it is one', t => {
  const s = street(t, [['plaster', 130, 2]])
  s.until(n => (n.barge?.reach ?? 1) < 0.3)
  assert.equal(s.go([...SPRINT, 'Space']).barge, undefined)
  for (let i = 0; i < 30; i++) assert.equal(s.go().barge, undefined)
  const f = street(t, [], { floor: 130 })
  f.until(n => n.ahead > 125)
  assert.ok(f.me.barge)
  for (let i = 0; i < 14; i++) f.go()
  for (let i = 0; i < 5; i++) assert.equal(f.go().barge, undefined, 'off the edge')
})

test('it is there all through a run: over a step down, between two answers and on a slow page', t => {
  for (const [clock, between] of [[1 / 120, 0], [1 / 60, 0], [1 / 60, 2], [1 / 30, 0], [0.2, 0]] as const) {
    const s = street(t, [['plaster', 350, 2]], { floor: 280, down: -3, clock, between })
    s.until(n => !!n.barge)
    let air = 0
    s.until(n => { assert.equal(n.barge?.run, 1, `at ${n.ahead}, ${clock}`); air += Number(n.aloft); return n.ahead > 380 })
    if (clock < 0.1) assert.ok(air > 1, 'there was no footing for a while')
    assert.equal(s.me.barge?.broke, 1)
  }
})

test('the next hold is another run, and has broken nothing', t => {
  const s = street(t, [['plaster', 130, 2]])
  s.until(n => n.ahead > 150)
  assert.deepEqual([s.me.barge?.run, s.me.barge?.broke], [1, 1])
  s.controls.press!(false)
  for (let i = 0; i < 12; i++) s.go()
  s.controls.press!(true)
  s.until(n => !!n.barge)
  const { run, broke, since } = s.me.barge!
  assert.deepEqual({ run, broke, since }, { run: 2, broke: 0, since: null })
})

test('turned away from a wall, they are told of it no more', t => {
  const s = street(t, [['steel', 130, 2]])
  s.until(n => n.barge?.reach != null)
  s.pose.yaw += Math.PI / 2
  s.until(n => n.barge?.reach === null)
  assert.ok(s.seen.at(-1)!.ahead < 127, 'before they came to it')
  for (let i = 0; i < 10; i++) { const { barge } = s.go(); assert.ok(barge, 'the same run'); assert.deepEqual([barge.run, barge.reach, barge.gap], [1, null, null]) }
})

test('without the switch nothing is ever told, and nothing looked at', t => {
  for (const rupture of [true, false]) {
    const s = street(t, [['plaster', 130, 2]], { rupture })
    s.until(n => n.ahead > 150)
    assert.equal(s.seen.some(n => n.smashed), true, 'the run itself is the same')
    assert.equal(s.tool.rupture, rupture)
    assert.equal(s.me.barging !== null, rupture)
    assert.equal(s.seen.some(n => n.barge), rupture)
    assert.equal(s.look.calls > 0, rupture)
  }
})

test('the switch moves neither the runner, nor a bone of the figure, nor the eye', t => {
  for (const clock of [1 / 120, 1 / 60, 1 / 30, 0.2]) for (const turn of [0, 0.35]) {
    const runs = [true, false].map(rupture => {
      // (A slow page has the strength only later.)
      const on = clock > 0.1 ? 200 : 0
      const s = street(t, [['plaster', 130 + on, 2], ['glass', 200 + on, 2], ['steel', 300 + on, 2]], { rupture, clock }), frames: number[][] = []
      // (They turn behind the first wall, and stand at last.)
      const second = 1 / Math.min(clock, 0.1)
      let turned = false
      for (let i = 0; i < 20 + 5.5 * second; i++) {
        if (!turned && s.seen.some(n => n.smashed)) { s.pose.yaw += turn; turned = true }
        const { ahead, speed } = s.go(i > 20 + 4.5 * second ? [] : SPRINT)
        frames.push([ahead, speed, s.me.back, s.pose.x, s.pose.y, s.pose.z, s.pose.yaw, s.pose.pitch, s.pose.lens?.wide ?? 0, ...s.inst.worldMats])
      }
      return { frames, told: s.seen.filter(n => n.barge).length, broke: s.seen.filter(n => n.smashed).length }
    })
    const [on, off] = runs, other = on.frames.filter((f, i) => f.length !== off.frames[i].length || f.some((v, k) => !Object.is(v, off.frames[i][k]))).length
    assert.ok(on.told > 5 && off.told === 0 && on.broke > 0 && on.broke === off.broke, `a run that breaks walls, told only with the switch (${JSON.stringify([on.told, off.told, on.broke, off.broke])})`)
    assert.equal(other, 0, `frames that are drawn otherwise, of ${on.frames.length} at ${clock} s, turned ${turn}`)
  }
})

test('a page of 200 ms a frame: the same story in fewer frames', t => {
  const s = street(t, [['plaster', 330, 2], ['glass', 420, 2]], { clock: 0.2 })
  s.until(n => n.ahead > 480)
  const told = s.seen.filter(n => n.barge), hits = told.flatMap((n, i) => n.smashed ? [i] : [])
  assert.equal(hits.length, 2)
  for (const [k, hit] of hits.entries()) {
    const first = told.findIndex((n, i) => i > (hits[k - 1] ?? -1) && n.barge!.reach !== null)
    comesTo(told.slice(first, hit + 1), [330, 420][k], k)
    assert.ok(told[hit].barge!.reach! < 0.1, 'in the last frame before the answer')
    const next = told[hit + 1].barge!
    assert.deepEqual([next.broke, next.since], [k + 1, 0])
    near(told[hit + 2].barge!.since!, 0.2, 1e-9, 'by the clock the picture goes by')
  }
})

test('what is only low or high is ahead, but is no wall for the shoulders', () => {
  const at = (low: number, high: number) => wayAhead((_x, y, z) => Number(z <= -20 && y >= low && y <= high), [0.5, 0, 0.5], [0, 0, -70], 0)
  const face = 19.5, reach = (face - 2) / 70
  for (const [name, low, high, gap, hit] of [
    ['a wall', 0, 30, face, reach], ['a planter', 0, 7, null, reach], ['a beam at the head', 16, 20, null, reach],
    ['a kerb they step up', 0, 4, null, null], ['a beam over the head', 17, 30, null, null],
  ] as const) {
    const told = at(low, high)
    assert.equal(told.gap, gap, name)
    if (hit === null) assert.equal(told.reach, null, name); else near(told.reach!, hit, 1e-9, name)
  }
})
