// Beside a car the key gets you in, whichever way you look, or says why not (#3331). Three people new to the game stood at
// a car's door with the view along the street, pressed F, and nothing happened and nothing said why: a car was offered
// only within 60 degrees of the view. The page's own street, living things, keys, pad and line; the bodies are stood in for.
//
//   node --test games/voxels-world/test/get-in.test.ts
import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { byTouch, scene, LONG, shown, thumb, WIDE } from './lib/get-in-scene.ts'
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
const away = async () => { s.stand(red.x, red.z + 300, EAST); await s.frames(40); s.entered.length = 0 }
const press = () => { s.entered.length = 0; s.tap(); return s.entered.join() }
/** What is got into: the one at the light, with its driver, or a parked one, which is awake by the time they are at it. */
const LIGHT = 'traffic', PARKED = 'awake navy one'
beforeEach(async () => { byTouch(false); await away() })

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
  s.padY()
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
      used = 0; s.entered.length = 0; s.padY()
      assert.deepEqual([used, s.entered.length], [1, 0], `Y, looking ${way}`)
    }
    beside(c, SIDE + 12, NORTH); await s.frames(20)
    used = 0; s.padY()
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
  const c = row[4], them = { id: 'w', name: 'Ada', at: [0, 0, 0] as [number, number, number], remote: true }
  const social = createSocial({ input: s.controls, observer: () => ({ at: s.feet, forward: s.look }) as never, candidates: () => [them] as never, suppressKey: () => false } as never)
  social.setCityStatus({ witnesses: [{ witnessId: 'w' }] } as never)
  const acted: string[] = [], act = social.act
  social.act = ((what: string, who: never) => { acted.push(what); return act.call(social, what as never, who) }) as never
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
    assert.ok(touch ? shown().key : shown().line, 'stopped')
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

test('a parked car that has no body yet is got into just the same', async () => {
  s.noBodies()
  // (Four at a time are waited for: those by the first place. The ones further on sleep.)
  s.stand(row[row.length - 8].x, row[row.length - 8].z + 40, EAST); await s.frames(10)
  const c = row[row.length - 5]
  beside(c, SIDE + 4, EAST); await s.frames(20)
  assert.match(shown().line ?? '', /^F Drive the /)
  assert.equal(press(), 'asleep')
})
