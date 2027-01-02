// Beside a car the key gets you in, whichever way you look, or says why not (#3331). Three people new to the game stood at
// a car's door with the view along the street, pressed F, and nothing happened and nothing said why: a car was offered
// only within 60 degrees of the view. The page's own street, living things, keys, pad and line; the bodies are stood in for.
//
//   node --test games/voxels-world/test/get-in.test.ts
import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { byTouch, scene, LONG, shown, thumb, WIDE } from './lib/get-in-scene.ts'
const { actions } = await import('../../../engine/page/actions.ts')
const { enteredVehicle } = await import('../../../engine/page/hud-enter.ts')
const { socialYields } = await import('../places/sf/main/social-keys.ts')
const { createCues } = await import('../places/sf/delivery/cues.ts')
const { createSocial } = await import('../../../engine/page/social.ts')

const s = await scene()
// The car at the light, and the row parked along the street south of it, with 2.2 m between.
const light = s.traffic(s.parked()[20].x, 0)!
await s.frames(10)
const red = s.car(light.id)!
const row = s.parked().filter((c) => c.z > red.z).sort((a, b) => a.x - b.x)
const SIDE = WIDE / 2, EAST = 0, SOUTH = 90, WEST = 180, NORTH = -90
const beside = (c: { x: number; z: number }, off: number, way: number, along = 6) => s.stand(c.x + along, c.z + off, way)
/** Away from every car for a moment, so that what was offered before is no part of it. */
const away = async () => { s.offer({}); s.stand(red.x, red.z + 300, EAST); await s.frames(40); s.entered.length = 0 }
const press = () => { s.entered.length = 0; s.tap(); return s.entered.join() }
/** What is got into: the one at the light, with its driver, or a parked one, which is awake by the time they are at it. */
const LIGHT = 'traffic', PARKED = 'awake navy one'
beforeEach(async () => { byTouch(false); await away() })

/** A bus in the lane beside a parked car, and the strip between them, from which both can be reached. */
const withBus = async (c: { x: number; z: number }, run: (x: number, z: number) => Promise<void>) => {
  const bus = s.traffic(c.x, 0, 'bus')!
  await s.frames(5)
  try { const b = s.car(bus.id)!; await run(b.x, (b.z + c.z) / 2) } finally { s.st.remove(bus.id); await s.frames(2) }
}
const BUS = 'The city bus can’t be driven.', FAST = 'Too fast to get in. Wait for it to slow down.'
/** Somebody who saw what the player did, beside them, and the keys for people as the city has them. */
const witness = () => {
  const them = { id: 'w', name: 'Ada', at: [0, 0, 0] as [number, number, number], remote: true }, acted: string[] = [], here = [them]
  const social = createSocial({ input: s.controls, observer: () => ({ at: s.feet, forward: s.look }) as never, candidates: () => here as never, suppressKey: (code: string) => socialYields(code, s.realm) } as never)
  social.setCityStatus({ witnesses: [{ witnessId: 'w' }] } as never)
  const act = social.act
  social.act = ((what: string, who: never) => { acted.push(what); return act.call(social, what as never, who) }) as never
  return { them, acted, social, here }
}

test('at the door and looking along the street: the line names the key, and it gets them in', async () => {
  for (const [what, c, off, mine] of [['a car stopped at a light', red, -SIDE - 4, LIGHT], ['a parked car', row[4], SIDE + 4, PARKED]] as const) for (const way of [EAST, WEST]) {
    await away()
    beside(c, off, way); await s.frames(20)
    assert.match(shown().line ?? '', /^F (Take|Drive) the /, `${what}, looking ${way}`)
    assert.equal(press(), mine, `${what}, looking ${way}`)
  }
})

test('the same by pad and by touch', async () => {
  beside(row[4], SIDE + 4, EAST); await s.frames(20)
  s.pad()
  assert.equal(s.entered.length, 1, 'Y')
  await away()
  byTouch(true)
  beside(row[4], SIDE + 4, EAST); await s.frames(20)
  assert.match(shown().key ?? '', /^Drive the /)
  thumb()
  assert.equal(s.entered.length, 1, 'the wheel under the thumb')
})

test('between a car at the light and a parked one: the one looked at, and it changes over as they turn', async () => {
  const c = row.find((p) => Math.abs(p.x - red.x) < 20)!
  const z = (red.z + c.z) / 2
  for (const [off, where] of [[0, 'midway'], [-5, 'nearer the one at the light'], [5, 'nearer the parked one']] as const) for (const [way, mine] of [[NORTH, LIGHT], [SOUTH, PARKED], [NORTH + 50, LIGHT], [SOUTH - 50, PARKED]] as const) {
    s.stand(red.x, z + off, way); await s.frames(20)
    assert.match(shown().line ?? '', mine === LIGHT ? /^F Take/ : /^F Drive/, `${where}, looking ${way}`)
    assert.equal(press(), mine, `${where}, looking ${way}`)
  }
})

test('with their back to it the key still works, but nothing tells of it', async () => {
  beside(row[4], SIDE + 8, SOUTH); await s.frames(20)
  assert.equal(shown().line, null)
  assert.equal(press(), PARKED)
  byTouch(true); await away()
  beside(row[4], SIDE + 8, SOUTH); await s.frames(20)
  assert.equal(shown().key, null)
  await away()
  beside(row[4], SIDE + 22, NORTH); await s.frames(20)
  assert.equal(press(), '', '2.2 m off')
})

test('a thing at hand keeps its key and its line from the car at their shoulder, and gives them up to a car they face', async () => {
  const c = row[4], at = { x: c.x / 10, z: (c.z + SIDE + 40) / 10 }
  let used = 0, label = ''
  const cues = createCues({ activeOrders: [], opts: { land: { ground_at: () => 40 }, hud: { cue: (text: string) => { label = text; return { remove() { label = '' } } } }, alive: s.alive, input: s.controls } } as never,
    [{ id: 'bench', name: 'Bench', ...at }] as never, (() => {}) as never, (() => { used++ }) as never)
  const here = () => cues.updateCues({ x: s.feet[0] / 10, z: s.feet[2] / 10 } as never, false)
  try {
    for (const way of [SOUTH, EAST]) {
      // By keys each has its own: E is the thing's, F the car's.
      beside(c, SIDE + 12, way); await s.frames(20); here()
      assert.match(label, /^E {2}Hang out/)
      used = 0; s.tap('KeyE')
      assert.equal(used, 1, `E, looking ${way}`)
      // By pad one button is both: the thing's.
      used = 0; s.entered.length = 0; s.pad()
      assert.deepEqual([used, s.entered.length], [1, 0], `Y, looking ${way}`)
    }
    beside(c, SIDE + 12, NORTH); await s.frames(20)
    used = 0; s.entered.length = 0; s.tap('KeyE')
    assert.deepEqual([used, s.entered.length], [1, 0], 'E, facing the car')
    used = 0; s.pad()
    assert.deepEqual([used, s.entered.length], [0, 1], 'Y, facing the car')
    cues.clearWorldCue(); await away()
    byTouch(true)
    for (const [way, said] of [[EAST, /Hang out/], [NORTH, /^Drive the /], [SOUTH, /Hang out/]] as const) {
      beside(c, SIDE + 12, way); await s.frames(20); here()
      assert.match(shown().key ?? '', said, `the thumb key, looking ${way}`)
    }
  } finally { cues.destroy() }
})

test('F stops a witness they face, with a car at their shoulder, and not one behind the car they face', async () => {
  const c = row[4], { them, acted, social } = witness()
  try {
    beside(c, SIDE + 6, EAST); them.at = [s.feet[0] + 15, s.feet[1], s.feet[2]]
    await s.frames(20); social.frame()
    assert.equal(social.target?.isWitness, true)
    assert.equal(press(), '', 'the car is left alone')
    assert.deepEqual(acted, ['intimidate'])
    assert.equal(shown().line, null)
    beside(c, SIDE + 6, NORTH); them.at = [s.feet[0], s.feet[1], s.feet[2] - 15]
    await s.frames(20); social.frame()
    assert.equal(press(), PARKED)
  } finally { social.destroy() }
})

test('walking or running along a row of parked cars nothing comes and goes, and the key works all the way', async () => {
  for (const touch of [false, true]) for (const speed of [37, 15]) {
    await away(); byTouch(touch)
    let changes = 0, was = false, steps = 0
    // (They come running, from out of reach.)
    for (let off = 60; off > 0; off -= speed / 60) { s.stand(row[2].x - 20, row[2].z + SIDE + 8 + off, EAST); await s.frames(1) }
    for (let x = row[2].x - 20; x < row[9].x; x += speed / 60, steps++) {
      s.stand(x, row[2].z + SIDE + 8, EAST); await s.frames(1)
      const now = !!(touch ? shown().key : shown().line)
      if (now !== was) changes++
      was = now
      // (Between two of them there can be more than the two metres to either.)
      const off = Math.min(...row.map((c) => Math.hypot(Math.max(0, Math.abs(c.x - x) - LONG / 2), 8)))
      if (steps % 20 === 10 && Math.abs(off - 20) > 1) assert.equal(!!press(), off < 20, `pressed on the way, ${(off / 10).toFixed(1)} m off`)
    }
    assert.equal(changes, 0, `${touch ? 'touch' : 'keys'} at ${speed / 10} m/s`)
    // They stop, and it is there within a third of a second. Then it stays while they go along that one car.
    await s.frames(20)
    const told = () => (touch ? shown().key : shown().line)
    assert.ok(told(), 'stopped')
    // (Looking along the row the next car is the one they look at, once it is within reach: they turn back before.)
    const c = row[5]
    for (const [way, to] of [[EAST, 12], [NORTH, LONG / 2]] as const) {
      await away(); beside(c, SIDE + 8, way, -LONG / 2); await s.frames(20)
      for (let at = -LONG / 2; at < to; at += 15 / 60) {
        beside(c, SIDE + 8, way, at); await s.frames(1)
        assert.ok(told(), `walking along it and looking ${way}, ${(at / 10).toFixed(1)} m from its middle`)
      }
    }
  }
})

test('a car that drives by, and a bus: pressed for, one line says why, once', async () => {
  const fast = s.traffic(red.x - 800, 60)!
  await s.frames(5)
  const c = s.car(fast.id)!
  assert.ok(c.v >= 25)
  const follow = async () => { const now = s.car(fast.id)!; s.stand(now.x, now.z - SIDE - 1, SOUTH); await s.frames(1) }
  await follow()
  assert.equal(shown().line, null, 'not before they press')
  assert.equal(press(), '')
  assert.equal(shown().line, 'Too fast to get in. Wait for it to slow down.')
  await new Promise((r) => setTimeout(r, 2700))
  assert.equal(shown().line, null, 'and it goes again')
  s.st.remove(fast.id)
  await away()
  press()
  assert.equal(shown().line, null, 'nowhere near a car the key says nothing')
  const bus = s.traffic(red.x - 800, 0, 'bus')!
  await s.frames(5)
  const b = s.car(bus.id)!
  s.stand(b.x, b.z - SIDE - 1, EAST); await s.frames(20)
  assert.equal(shown().line, null)
  assert.equal(press(), '')
  assert.equal(shown().line, 'The city bus can’t be driven.')
  // At a car that can be taken, that one's line is there at once.
  beside(row[4], SIDE + 4, NORTH); await s.frames(20)
  assert.match(shown().line ?? '', /^F Drive/)
})

test('a person they face has no key on a pad, nor by touch the place of the wheel: the car at their shoulder keeps both', async () => {
  const c = row[4], { them, acted, social } = witness()
  const meet = async () => { await away(); beside(c, SIDE + 6, EAST); them.at = [s.feet[0] + 15, s.feet[1], s.feet[2]]; await s.frames(20); social.frame(); s.entered.length = acted.length = 0 }
  try {
    await meet(); s.pad()
    assert.deepEqual([s.entered.join(), acted.join()], [PARKED, ''], 'Y')
    byTouch(true); await meet()
    assert.match(shown().key ?? '', /^Drive the /, 'the wheel')
    byTouch(false)
    // The car's key moved to another: F is still the person's, and the car is no longer in its way.
    assert.ok(actions.rebind('vehicle', 'KeyV').ok)
    await meet()
    assert.match(shown().line ?? '', /^V Drive the /)
    s.tap('KeyV')
    assert.deepEqual([s.entered.join(), acted.join()], [PARKED, ''], 'V')
    await meet(); s.tap('KeyF')
    assert.deepEqual([s.entered.join(), acted.join()], ['', 'intimidate'], 'F')
  } finally { actions.reset('vehicle'); social.destroy() }
})

test('F a moment late still stops a witness who is about, once; one who is gone leaves it to the car', async () => {
  const c = row[4], { them, acted, social, here } = witness()
  const meet = async () => { beside(c, SIDE + 6, EAST); them.at = [s.feet[0] + 15, s.feet[1], s.feet[2]]; await s.frames(20); social.frame(); assert.equal(social.target?.isWitness, true); acted.length = 0 }
  try {
    await meet()
    here.length = 0; social.frame()
    assert.deepEqual([press(), acted.join()], [PARKED, ''], 'gone')
    here.push(them); await away(); await meet()
    beside(c, SIDE + 6, WEST); await s.frames(1); social.frame()
    assert.equal(social.target, null)
    assert.deepEqual([press(), acted.join()], ['', 'intimidate'], 'behind them now')
    acted.length = 0
    assert.deepEqual([press(), acted.join()], [PARKED, ''], 'and a second time')
    // Stopped in time, and out of view then: that was it.
    await away(); await meet(); press()
    assert.equal(acted.join(), 'intimidate')
    beside(c, SIDE + 6, WEST); await s.frames(1); social.frame(); acted.length = 0
    assert.deepEqual([press(), acted.join()], [PARKED, ''], 'after they were stopped')
  } finally { social.destroy() }
})

test('whatever is open keeps the keys, the pad and the view as a bus or a car comes up beside them', async (t) => {
  const hot: string[] = [], unbind = s.controls.always('KeyM', () => { hot.push('M'); return true })
  const x = row[4].x, z = (red.z + row[4].z) / 2 - 8
  try {
    for (const open of [{ name: 'auto-store', solid: true }, { name: 'typing', solid: true, text: true }, { name: 'playing', solid: true, every: true }, { name: 'garage', solid: true, text: true, still: true }]) await t.test(open.name, async () => {
      const all: unknown[] = []
      await new Promise((r) => setTimeout(r, 2600))
      for (const [what, speed, model] of [['nothing'], ['a bus', 0, 'bus'], ['a car driving past', 60, 'one'], ['a car that waits', 0, 'one']] as [string, number?, string?][]) {
        await away(); s.stand(x, z, NORTH); await s.frames(5)
        // (The parked car behind them is theirs to take: here only what comes up is looked at.)
        const heard: string[] = [], close = s.controls.push({ ...open, key: (code) => { heard.push(code); return true } })
        hot.length = s.entered.length = 0
        s.controls.turn(); s.controls.turnBy!(0.25, 0)
        const c = model === undefined ? null : s.traffic(speed ? x - 30 : x, speed!, model)!
        await s.frames(5)
        const top = s.controls.top, turned = s.controls.turn()[0]
        for (const key of ['KeyF', 'KeyM', 'KeyE']) s.tap(key)
        for (const button of [3, 12, 0]) s.pad(button)
        if (c) assert.ok(Math.abs(s.car(c.id)!.x - x) < LONG / 2 + 20, `${what} is there`)
        all.push({ top, turned, heard: heard.join(), hot: hot.join(), entered: s.entered.join(), word: [BUS, FAST].includes(shown().line ?? '') })
        close()
        if (c) s.st.remove(c.id)
        await s.frames(2)
        assert.deepEqual(all.at(-1), all[0], `${open.name} open, and ${what}`)
      }
    })
  } finally { unbind() }
})

/** Between a bus and a parked car that is `mine` to get into. */
const facesOne = async (c: { x: number; z: number }, mine: string) => withBus(c, async (x, z) => {
  s.stand(x, z, NORTH); await s.frames(20)
  assert.equal(shown().line, null)
  assert.equal(press(), '', 'facing the bus, the car behind them')
  assert.equal(shown().line, BUS)
  for (const [at, way, what] of [[x, EAST, 'at the door, the bus at their other side'], [c.x - LONG / 2 - 10, NORTH + 30, 'facing the bus, the car at their side']] as const) {
    s.stand(at, z + 90, way); await s.frames(5); s.stand(at, z, way); await s.frames(20)
    assert.match(shown().line ?? '', /^F Drive the /, what)
    assert.equal(press(), mine, what)
  }
})
test('facing a bus with a parked car behind them, the key says why; at the door of a car a bus is not in the way', () => facesOne(row[4], PARKED))

test('a car that drives past: the same', async () => {
  const c = row[12], z = (red.z + c.z) / 2
  for (const [way, mine] of [[NORTH, ''], [EAST, PARKED]] as const) {
    await away()
    s.stand(c.x, z, way); await s.frames(20)
    const fast = s.traffic(c.x - 30, 60)!
    await s.frames(5)
    assert.ok(s.car(fast.id)!.v >= 25)
    assert.equal(press(), mine, `looking ${way}`)
    if (!mine) assert.equal(shown().line, FAST)
    s.st.remove(fast.id)
  }
})

test('by pad Y says why too, unless something at hand answers it', async () => {
  const c = row[4]
  await withBus(c, async (x, z) => {
    s.stand(x, z - 8, NORTH); await s.frames(20)
    s.pad()
    assert.deepEqual([s.entered.length, shown().line], [0, BUS])
    await away(); await new Promise((r) => setTimeout(r, 2600))
    s.stand(x, z - 8, NORTH); s.offer({ open: 'KeyE' }); s.asked.length = 0; await s.frames(20)
    s.pad()
    assert.deepEqual([s.asked.join(), s.entered.length, shown().line], ['open', 0, null])
  })
})

test('what a realm’s rules offer keeps its key from a car they do not face, and from the word about a bus', async () => {
  const c = row[4]
  for (const way of [EAST, SOUTH]) {
    await away(); s.offer({ wave: 'KeyF', open: 'KeyE' })
    beside(c, SIDE + 6, way); await s.frames(20); s.asked.length = 0
    assert.equal(press(), '', `F, looking ${way}`)
    s.entered.length = 0; s.pad()
    assert.deepEqual([s.asked.join(), s.entered.length], ['wave,open', 0], `F and then Y, looking ${way}`)
  }
  beside(c, SIDE + 6, NORTH); await s.frames(20); s.asked.length = 0
  assert.equal(press(), PARKED, 'a car they face comes first')
  await s.frames(5); s.entered.length = 0; s.pad()
  assert.deepEqual([s.asked.join(), s.entered.length], ['', 1])
  await withBus(c, async (x, z) => {
    await away(); await new Promise((r) => setTimeout(r, 2600))
    s.offer({ wave: 'KeyF' }); s.stand(x, z - 8, NORTH); await s.frames(20); s.asked.length = 0
    assert.equal(press(), '')
    assert.deepEqual([s.asked.join(), shown().line], ['wave', null])
  })
})

test('a street that is switched off or begun again has nothing more to say', async () => {
  await withBus(row[4], async (x, z) => {
    for (const end of ['off', 'reset'] as const) {
      await away(); await new Promise((r) => setTimeout(r, 2600))
      s.stand(x, z - 8, NORTH); await s.frames(20)
      assert.equal(s.controls.live('no-way-in'), true)
      try {
        if (end === 'off') s.st.enabled = false; else s.st.reset()
        assert.equal(s.controls.live('no-way-in'), false, end)
        press()
        assert.equal(shown().line, null, end)
      } finally { s.st.enabled = true }
      await s.frames(5)
    }
  })
})

test('with the world’s time slowed down or stopped the line is as steady, and being carried there is not running', async () => {
  // (Cars that wait in the lane: those are told of by the street, which goes by the world's time.)
  const queue = [4, 3, 2, 1, 0].map((i) => s.traffic(red.x - 900 + i * 60, 0)!.id), z = red.z - SIDE - 1
  await s.frames(5)
  const at = queue.map((id) => s.car(id)!.x).sort((a, b) => a - b)
  assert.ok(at.every((x, i) => !i || x - at[i - 1] < LONG + 20), 'they stand close')
  try {
    for (const rate of [1, 0.15, 0]) {
      await away()
      const x0 = at[0] - 20, x1 = at[4]
      for (let off = 80; off > 0; off -= 37 / 60) { s.stand(x0 - off, z, EAST); await s.frames(1, 1 / 60, rate) }
      let changes = 0, was = false
      for (let x = x0; x < x1; x += 37 / 60) {
        s.stand(x, z, EAST); await s.frames(1, 1 / 60, rate)
        if (!!shown().line !== was) { was = !was; changes++ }
      }
      assert.equal(changes, 0, `running, the world at ${rate}`)
      await s.frames(20, 1 / 60, rate)
      assert.match(shown().line ?? '', /^F Take/, `stopped, the world at ${rate}`)
    }
    await away()
    s.stand(at[2], z, EAST); await s.frames(1)
    assert.match(shown().line ?? '', /^F Take/, 'set down there')
  } finally { for (const id of queue) s.st.remove(id) }
})

test('after a ride, and after a run that ended in one, they stand still: the line is there at once', async () => {
  const c = row[4], run = async () => { for (let off = 60; off > 4; off -= 37 / 60) { beside(c, SIDE + off, EAST); await s.frames(1) } }
  await run()
  assert.equal(shown().line, null, 'running up to it')
  const car = s.alive.near!
  assert.ok(car)
  await s.ride(car, 10)
  await s.frames(2)
  assert.match(shown().line ?? '', /^F Drive/)
})

test('a parked car that has no body yet is got into just the same', async () => {
  s.noBodies()
  s.offer({})
  // (Four at a time are waited for: those by the first place. The ones further on sleep.)
  s.stand(row[row.length - 7].x, row[row.length - 7].z - 22, EAST); await s.frames(10)
  const c = row[row.length - 5]
  beside(c, SIDE + 4, EAST); await s.frames(20)
  assert.match(shown().line ?? '', /^F Drive the /)
  assert.equal(press(), 'asleep')
})

test('between a bus and a parked car without a body: the same as with one', () => facesOne(row[row.length - 5], 'asleep'))

test('somebody who has got into a car before is not told of the key again, and it works and says why as ever', async () => {
  enteredVehicle()
  const c = row[row.length - 5]
  beside(c, SIDE + 4, NORTH); await s.frames(20)
  assert.equal(shown().line, null)
  assert.equal(press(), 'asleep')
  await withBus(c, async (x, z) => {
    s.stand(x, z, NORTH); await s.frames(20)
    assert.equal(press(), '')
    assert.equal(shown().line, BUS)
  })
  await away(); byTouch(true)
  beside(c, SIDE + 4, NORTH); await s.frames(20)
  assert.match(shown().key ?? '', /^Drive the /, 'by touch the wheel is the way in, every time')
})
