// Asking the world for a seat (#2447): what happens to the answer. The seat is the world's to give, and its answer takes a
// moment: whatever the player does meanwhile, one request is answered at a time, nobody is sat down in the middle of
// something else, and a seat that is not taken is given back. No page, no server: kits/vehicles/living/seats.ts by itself.
//
//   node --test kits/test/car-boarding.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLivingSeats, LAGS } from '../vehicles/living/seats.ts'

const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
/** A page beside a shared car, and a world that answers when it is told to. `way` is what the way in says of being asked for a seat. */
function page(way = () => true) {
  const car = { ref: 'coupe', alive: true, size: [46, 16, 20], motor: { front: 0 }, seats: [[24, 3, 6], [24, 3, 14]], state: { speed: 0 } }
  const asked = [], did = []
  let down = false
  const input = { held: () => down }
  const ls = {
    M: 10, near: car, riding: null, seatName: 'driver', coarse: { matches: false },
    placeOf: (_t, at) => [at[0], 0, at[2]],
    enterThing: (t) => did.push(`wheel of ${t.ref}`), mount: (t, how) => { did.push(t ? `mounted ${how?.seat ?? ''}` : 'put out'); ls.riding = t; ls.seatName = how?.seat },
    o: {
      input, pose: { x: 2.4, y: 0, z: 2.4 }, body: () => [24, 0, 24], hud: { notice: (s) => did.push(s) },
      onEnterSeat: (t, seat) => { const said = way(ls); did.push(`way in to ${seat}: ${said}`); return said },
      world: { aboard: () => [], ride: (id, on, seat) => { if (!on) { asked.push(`gives back ${id}`); return Promise.resolve('ok') } asked.push(`asks for ${seat}`); return new Promise((answer) => { ls.answer = answer }) } },
    },
  }
  const seats = createLivingSeats(ls)
  return { ls, car, seats, asked, did, key: (on) => { down = on } }
}

test('held for a seat, let go and tapped again before the world has answered, there is one way in', async () => {
  const { ls, car, seats, asked, did, key } = page()
  key(true); seats.press(car)
  for (let t = 0; t < 0.4; t += 0.05) seats.onFoot(0.05)
  assert.deepEqual(asked, ['asks for front'])
  key(false); seats.onFoot(0.05)
  key(true); seats.press(car); key(false); seats.onFoot(0.05)
  seats.wheel(car)
  assert.deepEqual(did, [], 'the tap waits its turn: nobody is on their way to the wheel')
  ls.answer('ok'); await tick()
  assert.deepEqual(did, ['way in to front: true'])
  assert.deepEqual(asked, ['asks for front'])
})

test('an answer that comes in the middle of something else sits nobody down, and the seat is given back', async () => {
  const { ls, car, seats, asked, did } = page(() => 'busy')
  void seats.board(car, 'front')
  ls.answer('ok'); await tick()
  assert.deepEqual(did, ['way in to front: busy'])
  assert.equal(ls.riding, null)
  assert.deepEqual(asked, ['asks for front', 'gives back coupe'])
})

test('a seat refused because the world has them somewhere else yet says so', async () => {
  const { ls, car, seats, did } = page()
  void seats.board(car, 'front')
  ls.answer('far'); await tick()
  assert.deepEqual(did, [LAGS]); assert.match(LAGS, /catching up with where you are/)
})

test('with no way in to be shown they sit down at once, as before', async () => {
  const { ls, car, seats, did } = page(() => false)
  void seats.board(car, 'front')
  ls.answer('ok'); await tick()
  assert.deepEqual(did, ['way in to front: false', 'mounted front'])
})

test('a world that does not answer holds nobody up, and what it says after all is given back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { ls, car, seats, asked, did } = page()
  void seats.board(car, 'front')
  assert.equal(seats.asking, true)
  t.mock.timers.tick(4001); await tick()
  assert.equal(seats.asking, false)
  assert.equal(did.length, 1, 'they are told')
  const late = ls.answer
  asked.length = 0
  late('ok'); await tick()
  assert.deepEqual(asked, ['gives back coupe'])
  // Asked again meanwhile, the seat is the newer request's.
  void seats.board(car, 'front')
  const first = ls.answer
  t.mock.timers.tick(4001); await tick()
  void seats.board(car, 'front')
  asked.length = 0
  first('ok'); await tick()
  assert.deepEqual(asked, [])
})

test('a seat lost to somebody else puts them out of it, or stops them on their way to it', () => {
  const { ls, car, seats, did } = page()
  seats.lost('coupe')
  assert.deepEqual(did, [], 'nothing of theirs')
  let onTheWay = true
  ls.o.onLostSeat = (ref) => { const was = onTheWay; onTheWay = false; if (was) did.push(`stops on the way to ${ref}`); return was }
  seats.lost('coupe'); seats.lost('coupe')
  assert.deepEqual(did, ['stops on the way to coupe', 'Someone took your seat while you were away.'])
  did.length = 0; ls.riding = car
  seats.lost('coupe')
  assert.deepEqual(did, ['put out', 'Someone took your seat while you were away.'])
})

test('the wheel asked for while its driver is still climbing out is taken when it comes free, and not long after', async () => {
  for (const [late, takes] of [[1, true], [5, false]]) {
    const { ls, car, seats, asked, did } = page()
    let there = [{ seat: 'driver', name: 'Ada' }]
    Object.assign(ls, { riding: car, seatName: 'front', showButtons() {}, moveOver: (seat) => { ls.seatName = seat } })
    ls.o.world.aboard = () => there
    seats.sat(car); seats.riding(car, 0.1)
    assert.equal(seats.key('KeyR', false), true)
    assert.deepEqual(asked, [], 'the driver has it still')
    for (let t = 0; t < late; t += 0.1) seats.riding(car, 0.1)
    there = []; seats.riding(car, 0.1)
    assert.deepEqual(asked, takes ? ['asks for driver'] : [])
    if (takes) { ls.answer('ok'); await tick(); assert.equal(ls.seatName, 'driver') }
    else assert.match(did.at(-1), /The wheel is free/)
  }
})
