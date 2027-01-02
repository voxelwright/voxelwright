// The arrival's rules (#711, page/homecoming.ts), without a page: where a player arrives (their saved place, else
// their last car, else North Beach; another realm's records are not theirs here), how many drops the camera makes
// (3 to 5 with the swing into the body; fewer with reduced motion), what they are found doing (a bench or a café table
// within reach, else a shop's front, else standing), the car brought along, and standing up again as they set off.
// The page check (test/sf-arrival.mjs) runs it in San Francisco.
//
//   node test/homecoming.mjs
import { CAR_FAR, DISSOLVE, FIRST_PLACE, SCENIC, SEAT_REACH, SETTLE_MS, SHOP_REACH, STARTS, SWOOP_CLEAR, TO_TABLE, bezier3, clearEye, drops, goal, headingOf, homecoming, pick, startAsked, swoopBend } from '../page/homecoming.ts'
import { SITTER_OUT } from '../page/neighborhood-props.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const near = (a, b, d = 1e-6) => Math.abs(a - b) <= d

const pinned = { realm: 'sf', release: 'r1' }
const place = { x: 535_000, y: 120, z: 672_000, yaw: 1.1, ...pinned }
const summonCar = { car: { from: 'summon', model: 'coupe', color: 'Blue' }, pose: { x: 535_200, y: 118, z: 672_100, yaw: 0.4 }, left: 1, ...pinned }

console.log('goal')
{
  const g = goal(place, summonCar, 'sf')
  check(g.from === 'saved' && near(g.x, 53_500) && near(g.z, 67_200) && near(g.yaw, 1.1), `a saved place is where they arrive, in metres (${g.x}, ${g.z})`)
  check(g.car?.kind.from === 'summon' && g.car.left.x === 535_200, 'the last car comes along, with where it was left')
  check(goal({ ...place, release: 'r2' }, null, 'sf').from === 'saved', 'a newer release of the same realm keeps the place')
  check(goal({ ...place, realm: 'city' }, null, 'sf').from === 'first', "another realm's place is not where they arrive here")
  const byCar = goal(null, summonCar, 'sf')
  check(byCar.from === 'car' && near(byCar.x, 53_520), 'no place on foot: where they left their car')
  const first = goal(null, null, 'sf')
  check(first.from === 'first' && first.x === FIRST_PLACE.x && first.car === null && first.name === 'North Beach', 'nothing saved: North Beach, no car')
  check(goal(place, { ...summonCar, car: { from: 'other', name: 'made thing' } }, 'sf').car === null, 'a car that cannot be made again (a made thing) is not brought')
  check(goal(place, { ...summonCar, pose: { ...summonCar.pose, x: place.x + CAR_FAR + 10 } }, 'sf').car === null, `a car left more than ${CAR_FAR / 10_000} km away is not brought`)
  check(goal(place, null, 'sf', () => false).from === 'first', 'a place outside what the release lists is not used')
  check(goal({ ...place, x: NaN }, null, 'sf').from === 'first', 'a place that is not a number is not used')
  const street = goal(place, { ...summonCar, car: { from: 'street', model: 'suv', paint: 2, name: 'red Richter K3', coat: 3000 } }, 'sf')
  check(street.car?.kind.from === 'street' && street.car.kind.coat === 3000, 'a street car (the K3) comes along in its paint')
}

console.log('a start asked for by name (#2504)')
{
  const ask = (q) => startAsked(new URLSearchParams(q)), clay = STARTS.clay
  check(ask('start=clay') === clay && ask('start=clay&hour=13&rain=0') === clay, 'the address names it, with an hour and rain of its own or without')
  check(['', 'start=', 'start=nowhere', 'start=toString', 'start=__proto__'].every((q) => ask(q) === null), 'no name, or one that is not a start, is none')
  check(['intro=1', 'delivery=1', 'arrival=0', 'first=0', 'first=1', 'll=37.8,-122.4', 'at=1,2,3', 'scenario=rush-hour-rain-night'].every((q) => ask(`start=clay&${q}`) === null), 'another way in beside it (the intro, a delivery, a place, a scenario) goes first')
  const g = goal(place, summonCar, 'sf', () => true, clay)
  check(g.from === 'start' && g.x === clay.x && g.z === clay.z && g.yaw === clay.yaw && g.car === clay.car, 'it comes before a saved place and car, with its own car')
  check(goal(place, summonCar, 'sf', (x) => x !== clay.x * 10, clay).from === 'saved', 'a release without that street: the saved place as before')
  check(goal(null, null, 'sf').from === 'first' && goal(null, null, 'sf', () => true, null).x === FIRST_PLACE.x, 'a first visit that asks for none still lands at North Beach')
  for (const [name, s] of Object.entries(STARTS)) {
    const dx = s.car.left.x / 10 - s.x, dz = s.car.left.z / 10 - s.z, far = Math.hypot(dx, dz)
    const ahead = (dx * Math.sin(s.yaw) - dz * Math.cos(s.yaw)) / far
    check(far >= 3 && far <= 12 && ahead > 0.5, `${name}: the car is a few steps off (${far.toFixed(1)} m) and in the view they arrive to`)
    check(s.sky.hour >= 0 && s.sky.hour < 24 && [s.sky.rain, s.sky.haze, s.sky.clouds].every((v) => v >= 0 && v <= 1), `${name}: opens in a real sky (${JSON.stringify(s.sky)})`)
  }
}

console.log('drops')
{
  const to = { x: 53_500, z: 67_200, yaw: 1.1 }
  const d = drops(SCENIC, to)
  check(d.length + 1 >= 3 && d.length + 1 <= 5, `3 to 5 phases with the swing into the body (${d.length} drops + 1)`)
  check(d.every((x, i) => i === 0 || x.to.span < d[i - 1].to.span) && d[0].to.span < SCENIC.span, 'each drop comes lower than the one before')
  check(d.every((x) => x.s > 0 && x.s <= 1), `each is swift, a second at most (${d.map((x) => x.s.toFixed(2)).join(', ')} s)`)
  check(d.slice(0, -1).every((x) => x.hold > 0 && x.hold < 0.3) && d.at(-1).hold === 0, 'a short rest between drops, none after the last')
  check(d.at(-1).to.span <= 165, `the last is low enough that the map has turned into the street (${d.at(-1).to.span} m across)`)
  check(d.every((x) => x.to.cx === to.x && x.to.cz === to.z), 'every drop is over the goal')
  const facing = SCENIC.yaw + Math.atan2(Math.sin(to.yaw - SCENIC.yaw), Math.cos(to.yaw - SCENIC.yaw))
  check(d.every((x) => near(x.to.yaw, facing)), 'no drop turns: each faces the way the player will (the opening has turned to it)')
  check(d.slice(0, -1).every((x) => x.to.span >= DISSOLVE.hi) && d.at(-1).to.span <= DISSOLVE.lo, `only the last drop crosses from the map into the street (${DISSOLVE.hi} to ${DISSOLVE.lo} m)`)
  check(d.at(-1).s > d[1].s, `the last drop, where the map melts away, is the slowest after the first (${d.at(-1).s} s)`)
  const across = drops(SCENIC, { x: SCENIC.cx + 6000, z: SCENIC.cz + 2000, yaw: 0 })
  check(across.length === d.length + 1 && across.length + 1 <= 5, `across the city: one more, high, drop (${across.length})`)
  const total = d.reduce((t, x) => t + x.s + x.hold, 0)
  check(total < 3, `the drops take under 3 s (${total.toFixed(2)} s)`)
  const gentle = drops(SCENIC, to, true)
  check(gentle.length < d.length && gentle.every((x) => x.s === 0), `reduced motion: fewer drops (${gentle.length}), shown as still pictures, no camera motion`)
}

console.log('pick')
{
  const at = { x: 1000, z: 1000 }
  const free = () => 50
  const bench = { x: 1100, y: 40, z: 1000, yaw: 0.3, kind: 'bench', name: 'Washington Square' }
  const patio = { x: 1050, y: 40, z: 1000, yaw: 0.2, kind: 'patio', name: 'Caffe Trieste' }
  const shop = { x: 1020, y: 40, z: 1000, yaw: 0.1, kind: 'shop', name: 'City Lights' }
  check(pick(at, [shop, bench], free)?.kind === 'bench', 'a bench within reach comes before a nearer shop')
  check(pick(at, [shop, bench, patio], free)?.name === 'Caffe Trieste', "the nearest seat: a café's table nearer than the bench")
  check(pick(at, [shop, { ...bench, x: at.x + SEAT_REACH + 1 }], free)?.kind === 'shop', 'a bench out of reach: the shop front')
  check(pick(at, [{ ...shop, x: at.x + SHOP_REACH + 1 }], free) === null, 'nothing in reach: they stand where they were')
  check(pick(at, [bench, shop], (x) => (x === 1100 ? null : 50))?.kind === 'shop', 'a seat with no room for a body is passed over')
  check(pick(at, [bench], () => 61)?.y === 61, "the body's height is where its feet stand there")
  check(pick(at, [{ ...bench, yaw: NaN }], free) === null, 'a spot that is not numbers is not taken')
  // Two tables in a row along Stockton St, as a first visit found them: the nearest chair had the other table's parasol
  // right before the eye behind it (#2504).
  check(TO_TABLE === SITTER_OUT.cafe, `a sitter is ${TO_TABLE} cells from the table`)
  for (const yaw of [0, 0.7, 2.98, -1.9]) {
    const table = (along, name) => [1, -1].map((dir) => {
      const face = yaw + (dir < 0 ? Math.PI : 0), x = at.x + Math.sin(yaw) * along, z = at.z - Math.cos(yaw) * along
      return { x: x - Math.sin(face) * TO_TABLE, y: 40, z: z + Math.cos(face) * TO_TABLE, yaw: face, kind: 'patio', name: `${name}${dir > 0 ? ' on' : ' back'}` }
    })
    const near = table(10, 'near'), row = [...near, ...table(-30, 'behind')]
    check(pick(at, near, free)?.name === 'near on', `facing ${yaw}: a table by itself, its nearest chair`)
    check(pick(at, row, free)?.name === 'near back', `facing ${yaw}: not the chair with the next table's parasol behind it, but the one across`)
    check(pick(at, [...row, ...table(50, 'ahead')], free)?.name === 'behind on', `facing ${yaw}: of three in a row, a chair at the end, with the others before it`)
    const far = { x: at.x - Math.sin(yaw) * 200, y: 40, z: at.z + Math.cos(yaw) * 200, yaw: yaw + Math.PI / 2, kind: 'patio', name: 'far' }
    check(pick(at, [...near, far], free)?.name === 'near on', `facing ${yaw}: a table further off than the eye is in nobody's way`)
  }
}

console.log('heading')
{
  for (const [yaw, fx, fz] of [[0, 0, -1], [Math.PI / 2, 1, 0], [Math.PI, 0, 1]]) {
    const h = headingOf(yaw)
    check(near(Math.cos(h), fx, 1e-9) && near(Math.sin(h), fz, 1e-9), `facing ${yaw.toFixed(2)} is a heading along (${fx}, ${fz})`)
  }
}

console.log('wiring')
{
  const watchers = new Set()
  const log = []
  let moving = false, clock = 0
  const needs = {
    now: () => clock,
    place, car: summonCar, realm: 'sf', inside: () => true, footing: () => 50,
    spots: () => [{ x: place.x + 40, y: 40, z: place.z, yaw: 0.5, kind: 'bench', name: 'Square' }],
    claim: (a) => log.push(a ? 'claim' : 'unclaim'),
    restore: async (car, by) => { log.push(`restore ${car.kind.from} by ${by.x},${by.z} ahead ${by.ahead.toFixed(2)}`); return {} },
    sit: (on) => log.push(on ? 'sit' : 'stand'), phone: (on) => log.push(on ? 'phone' : 'pocket'),
    moving: () => moving, watch: (f) => { watchers.add(f); return () => watchers.delete(f) },
    pointOut: () => log.push('point out'),
  }
  const { arrival, arrived } = homecoming(needs)
  check(arrival.goal.exact === true && arrival.from === SCENIC && arrival.goal.yaw === SCENIC.yaw, 'a saved place is stood on exactly, from the scenic opening, facing the way it looks')
  arrival.ready({ at: [place.x, 50, place.z], yaw: Math.PI / 2 })
  await new Promise((r) => setTimeout(r, 0))
  check(log[0] === `restore summon by ${place.x},${place.z} ahead ${headingOf(Math.PI / 2).toFixed(2)}` && arrived.car === 'parked', `the last car is made again beside where they stand, at a kerb in front of them (${log[0]}, ${arrived.car})`)
  const s = arrival.spot({ at: [place.x, 50, place.z], yaw: 1.1 })
  check(s && s.at[0] === place.x + 40 && s.name === 'Square' && arrived.spot?.kind === 'bench' && log.includes('claim'), "the bench is taken, its neighbour kept off it, and its square's name given for the pin")
  check(!log.includes('point out'), 'the car is not pointed out before they are down')
  arrival.landed({ at: s.at, yaw: s.yaw }, true)
  check(log.slice(-2).join() === 'sit,phone' && arrived.landed, 'they are found sitting, reading their phone')
  for (const f of [...watchers]) f()
  check(log.at(-1) === 'phone', 'still sitting while they do nothing')
  moving = true
  for (const f of [...watchers]) f()
  check(log.at(-1) === 'phone', 'a body still settling as it is set down does not count as setting off')
  clock = SETTLE_MS + 1
  for (const f of [...watchers]) f()
  check(log.slice(-3).join() === 'pocket,stand,unclaim' && watchers.size === 0, 'up as they set off, the phone put away, and the bench given back')
  arrival.here()
  arrival.here()
  check(log.filter((l) => l === 'point out').length === 1 && arrived.pointed, 'once down, the car is pointed out as theirs, once')
  // What they do where they stand may be setting off too (#2969): it ends the pose at once, and once.
  {
    const own = new Set(), seen = []
    const { arrival: to, arrived: there } = homecoming({ ...needs, moving: () => true, now: () => 0, watch: (f) => { own.add(f); return () => own.delete(f) }, sit: (on) => seen.push(on ? 'sit' : 'stand'), phone: (on) => seen.push(on ? 'phone' : 'pocket') })
    there.rise()
    check(seen.length === 0, 'nothing to end before they are down')
    to.spot({ at: [place.x, 50, place.z], yaw: 1.1 })
    to.landed({ at: s.at, yaw: s.yaw }, true)
    there.rise()
    there.rise()
    check(seen.join() === 'sit,phone,pocket,stand' && own.size === 0, `up and the phone put away when asked, without a step, and once (${seen.join()})`)
  }
  // The seat is chosen once the shops round there are built, not from the first few of them (#2504).
  let built = false
  const held = [], early = homecoming({ ...needs, settled: () => built, hold: (at) => held.push(at) })
  check(early.arrival.around({ at: [place.x, 50, place.z], yaw: 1.1 }) === false && held[0]?.x === place.x / 10, 'the shops are built round where they will be before a seat is looked for')
  built = true
  check(early.arrival.around({ at: [place.x, 50, place.z], yaw: 1.1 }) === true, 'and then it is')
  check(homecoming({ ...needs, settled: () => false, start: STARTS.clay }).arrival.around({ at: [0, 0, 0], yaw: 0 }) === true, 'a start that looks for no seat waits for none')
  const gone = homecoming(needs)
  gone.arrival.spot({ at: [place.x, 50, place.z], yaw: 1.1 })
  gone.arrival.abandoned()
  check(log.slice(-2).join() === 'claim,unclaim', 'an arrival cancelled before landing gives the seat back')
  const first = homecoming({ ...needs, place: null, car: null })
  check(first.arrival.goal.name === 'North Beach' && first.arrival.goal.sub === 'San Francisco' && !first.arrival.goal.exact && first.arrived.car === 'none', 'a first visit: North Beach, San Francisco, the nearest place with a view')
  // A first visit stands at the shop's front but looks at the street, not its wall (#3310); whoever comes back faces the shop.
  {
    const front = { x: 521_149, y: 40, z: 663_345, yaw: 0.7, kind: 'shop', name: 'Front' }, stand = { at: [521_250, 50, 663_400], yaw: SCENIC.yaw }
    const at = (more, spot = front) => { const h = homecoming({ ...needs, place: null, car: null, spots: () => [spot], ...more }); return { got: h.arrival.spot(stand), kept: h.arrived.spot } }
    const shown = at({}), back = at({ place: { ...place, x: 521_250, z: 663_400 } }), byCar = at({ car: { ...summonCar, pose: { ...summonCar.pose, x: 521_250, z: 663_400 } } })
    check(shown.got.at.join() === `${front.x},50,${front.z}` && shown.got.name === 'Front' && shown.kept.kind === 'shop', `a first visit by a shop stands at its front (${shown.got.at})`)
    const pyramid = Math.atan2(525_795 - front.x, front.z - 667_428), off = (v) => v.got.yaw - pyramid, top = Math.atan2(2_600 - 290, Math.hypot(525_795 - front.x, 667_428 - front.z))
    check(Math.abs(shown.got.yaw - front.yaw) > 1 && Math.abs(off(shown)) < 0.1 && shown.kept.yaw === shown.got.yaw, `but does not face it: the Pyramid is straight ahead (${(off(shown) * 57.3).toFixed(1)} degrees off)`)
    // The name's plate ends 15 degrees over the middle of a 1280x720 picture (and lower than that is clear of it on every other).
    check(top - shown.got.pitch < 0.26 && shown.got.pitch < 0.2, `looking up far enough to have its top under the place's name (${((top - shown.got.pitch) * 57.3).toFixed(1)} degrees over the middle)`)
    check([back, byCar].every((v) => v.got.yaw === front.yaw && v.got.pitch === undefined), 'a player who comes back, to their place or their car, still faces the shop')
    // The shops may take too long to come (entry.ts waits 4 s for them), and then there is no front to stand at.
    const none = homecoming({ ...needs, place: null, car: null, spots: () => [] }), to = none.arrival.spot(stand) === null && none.arrival.look(stand.at)
    check(to && Math.abs(to.yaw - Math.atan2(525_795 - stand.at[0], stand.at[2] - 667_428)) < 0.1 && to.pitch === shown.got.pitch && homecoming(needs).arrival.look(stand.at) === null, 'with no shop or seat to go to, a first visit still looks at the Pyramid, and whoever comes back as before')
    check(['bench', 'patio'].every((kind) => { const { got } = at({}, { ...front, kind }); return got.yaw === front.yaw && got.pitch === undefined }), 'and a seat is sat on its own way')
  }
  log.length = 0
  const begun = homecoming({ ...needs, start: STARTS.clay })
  check(begun.arrival.goal.exact === true && begun.arrival.goal.yaw === STARTS.clay.yaw && begun.arrival.goal.pin === 'Chinatown' && begun.arrival.goal.sub === 'San Francisco', 'a start is stood on exactly, facing its own way, under its own name')
  check(begun.arrival.spot({ at: [place.x, 50, place.z], yaw: 1.1 }) === null && !log.includes('claim'), 'on their feet there: no bench is looked for')
  check(begun.arrived.car === 'asked' && !begun.arrival.playable(), 'the loader waits for its car')
  begun.arrival.ready({ at: [STARTS.clay.x * 10, 570, STARTS.clay.z * 10], yaw: STARTS.clay.yaw })
  await new Promise((r) => setTimeout(r, 0))
  check(begun.arrived.car === 'parked' && log[0].startsWith('restore summon') && begun.arrival.playable(), 'its car is made and parked before they are down')
  const noRestore = homecoming({ ...needs, restore: undefined })
  check(noRestore.arrived.car === 'none' && noRestore.arrival.playable(), 'a saved car without a restore hook never leaves arrival.playable() permanently false (#1071)')
}

console.log('the swoop round what stands by the player')
{
  // The eye it ends at, 3 m behind and over a player facing north; the map's camera 300 m up and back.
  const to = [1000, 120, 1030], head = [1000, 114, 1000], from = [1000, 3000, 4000]
  const air = () => false
  const open = swoopBend(from, to, head, 0, air)
  check(open.blocked === 0 && open.seen === 0 && open.ctrl[2] > to[2], `with nothing in the way it bends in from behind them, as it was built (${open.ctrl.map(Math.round)})`)
  // A trunk (1 m across, 8 m tall) where that arc comes down, and a crown over it.
  const along = (c) => { for (let i = 1; i < 40; i++) { const p = bezier3(from, c, to, i / 40); if (p[1] < 220 && Math.hypot(p[0] - to[0], p[2] - to[2]) > 12) return p } return null }
  const at = along(open.ctrl)
  const trunk = (x, y, z) => Math.hypot(x - at[0], z - at[2]) < 8 && y < 220
  const round = swoopBend(from, to, head, 0, trunk)
  let grazes = 0
  for (let i = 1; i < 40; i++) { const u = i / 40, e = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2, p = bezier3(from, round.ctrl, to, e); if ([[0, 0], [SWOOP_CLEAR, 0], [-SWOOP_CLEAR, 0], [0, SWOOP_CLEAR], [0, -SWOOP_CLEAR]].some(([dx, dz]) => trunk(p[0] + dx, p[1], p[2] + dz))) grazes++ }
  check(round.blocked === 0 && grazes === 0 && round.ctrl.join() !== open.ctrl.join(), `a trunk on that arc: it bends round it instead (${round.ctrl.map(Math.round)}, ${grazes} samples near it)`)
  // The eye it ends at, 2 cells from a trunk beside it: brought in towards the head until it is clear.
  const trunkBy = (x, y, z) => Math.hypot(x - 1006, z - 1030) < 4
  const end = clearEye([1000, 116, 1000], to, trunkBy)
  const clearOf = [[0, 0], [SWOOP_CLEAR, 0], [-SWOOP_CLEAR, 0], [0, SWOOP_CLEAR], [0, -SWOOP_CLEAR]].every(([dx, dz]) => !trunkBy(end[0] + dx, end[1], end[2] + dz))
  check(clearOf && end[2] < to[2] && end[2] > 1000, `an eye that would graze a trunk ends nearer the head, clear of it (${end.map(Math.round)})`)
  check(clearEye([1000, 116, 1000], to, air).join() === to.join(), 'with nothing by it, the eye ends where the game puts it')
  const walled = swoopBend(from, to, head, 0, (x, y, z) => y < 400 && z > 1040)
  check(walled.blocked > 0 && Number.isFinite(walled.ctrl[0]), `boxed in everywhere: the arc that meets least, never none (${walled.blocked} samples)`)
}

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\nhomecoming: all passed')
