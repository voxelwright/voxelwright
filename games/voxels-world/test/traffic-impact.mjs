// #1822 — replay in 10 cm cells, on a flat road with the street's real wake and Wasm physics.
// node games/voxels-world/test/traffic-impact.mjs [--steps]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { numbers } from '../../../engine/page/living.ts'
import { unrun } from '../../../engine/page/runs.ts'
import { read } from '../../../engine/page/told.ts'
import { rotate, turnOf } from '../../../kits/open-world/street/models-render.ts'
import { createTrafficReactive } from '../../../kits/open-world/street/traffic-reactive.ts'
import { createTrafficShared } from '../../../kits/open-world/street/traffic-state.ts'
import { createTrafficSpawn } from '../../../kits/open-world/street/traffic-spawn.ts'
import { createTrafficWake } from '../../../kits/open-world/street/traffic-wake.ts'
import { DEFAULT_STREET_PLACE_CONFIG } from '../../../kits/open-world/street/types.ts'
import { VehicleTable } from '../../../kits/open-world/street/vehicles.ts'

const page = path => readFileSync(new URL('../../../engine/page/' + path, import.meta.url))
const wasm = await WebAssembly.compile(page('core.wasm'))
const fleet = id => {
  const spec = JSON.parse(page('valet/' + id + '.json'))
  return { ...spec, id, front: spec.motor.front, long: spec.size[0], wide: spec.size[2] }
}
const sport = fleet('furia'), taxi = fleet('paymo'), parked = fleet('pious')
const bus = { name: 'bus', long: 122, wide: 26, size: [122, 33, 26] }
const h = 1 / 120, road = 2400, x = 500, z = 400
const busSpeed = 139
const steps = process.argv.includes('--steps')

// A tick posts its answer before the worker runs any later kick. Match the
// actual SF scheduling order, including the first frame after a reset.
const loop = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
const tickAt = loop.indexOf('ph?.fallOn(dt)')
const streetCalls = [...loop.matchAll(/streetLife\?\.frame\(dt \* worldRate, v.*?$/gm)]
assert.ok(tickAt >= 0 && streetCalls.length === 2)
const tickFirst = streetCalls.some(call => call.index > tickAt)
const crossings = {
  'head-on': { heading: 0, velocity: [250, 0, 0], bus: [145, 0, Math.PI, busSpeed] },
  broadside: { heading: Math.PI / 2, velocity: [0, 0, 200], bus: [-30, 70, 0, busSpeed] },
}

// `felt` is the Race Tuner's `crashFeel`: 0 tells a crash ahead, by how fast the two close.
// `during` may step in before each tick.
async function replay(hz, scene, scrape, fifo = false, felt = 1, during) {
  const pendingKicks = []
  const crossing = crossings[scene]
  const flushKicks = () => {
    for (const kick of pendingKicks) assert.ok(core.living_kick(...kick))
    pendingKicks.length = 0
  }

  const { exports: core } = await WebAssembly.instantiate(wasm)
  const things = new Map(), kicks = [], crashes = [], impacts = [], hits = [], costs = [], struck = []
  let tick = 0, finish, closing, asked
  const write = (values, Type = Int32Array) => {
    const ptr = core.edits_room(values.length)
    new Type(core.memory.buffer, ptr, values.length).set(values)
  }
  write([5, 1, 0, 1000, road - 2, road, 100, 700, 6])
  core.world_edit(-1)
  const ingest = n => {
    const ptr = core.bodies_words()
    const told = read(new Uint32Array(core.memory.buffer, ptr, n))
    for (const { id, low, com } of told.born) things.set(id, { id, alive: true, at: low.map((v, i) => v + com[i]), com })
    for (const { id, pos, rot } of told.moves) {
      const t = things.get(id)
      if (!t) continue
      const f = rotate(rot, [1, 0, 0]), flat = Math.hypot(f[0], f[2]) || 1
      t.at = pos
      t.front = [f[0] / flat, 0, f[2] / flat]
    }
    for (const state of told.live) things.get(state.id).state = state
    for (const hit of told.struck) if ((hit.flags & 3) === 3) impacts.push([tick, hit.a, hit.b, hit.speed, hit.took])
    struck.push(...told.struck)
    while (struck.length > 64) struck.shift()
    assert.equal(told.broke.includes(1), false, 'rider survived')
  }
  const spawn = ({ low, size, cells, motor }) => {
    write(cells)
    ingest(core.living_spawn(...size, ...low, 0))
    const id = core.living_last(), params = numbers(motor)
    write(params, Float32Array)
    assert.ok(core.living_motor(id, params.length))
    return Object.assign(things.get(id), { size, motor })
  }
  const cells = unrun(sport.body.runs, sport.size.reduce((a, b) => a * b), sport.body.palette)
  const rider = spawn({ ...sport, low: [x, road + 2, z], cells })
  for (let i = 0; i < 90; i++) ingest(core.bodies_advance(h))
  // 532.978 s. Velocity direction is estimated from the approach. The 5 Hz samples give
  // forward speed and orientation, but no instantaneous slip vector or key-release time.
  // Restart at 533.187 s for the chain. Once the bus scrape is fixed, the
  // original approach misses the taxi, so it cannot exercise that handoff.
  const chain = scene === 'chain'
  // (Late, but there before the two overlap: the rebuilt taxi is bigger, and at eight ticks they already do.)
  const delay = scene === 'stall' ? 24 : scene === 'late' ? 5 : 0
  const heading = crossing?.heading ?? scrape?.heading ?? (chain ? 0.225 : 0.229)
  const start = [x, rider.at[1] + (chain ? 1.5 : 0), z]
  const approach = crossing?.velocity ?? (scrape ? [scrape.vx, 0, scrape.vz] : null)
  const motion = approach ? [...approach, 0, 0, 0] : chain ? [243, 0, -154, 0, 0, 0] : [257, 0, 34, 0, -0.45, 0]
  assert.ok(core.bodies_set_pose(rider.id, ...start, ...turnOf(sport, heading, 0), ...motion))
  ingest(core.bodies_flush())
  const alive = {
    riding: rider, struck, tune: { crashFeel: felt },
    where(t, source) {
      // A presentation pose can run ahead of the latest worker report. One
      // extra 5-cell advance between frames mimics the recorded speed outlier.
      if (t === rider && scene === 'street' && !source && tick > 0)
        return { ...t, at: [t.at[0] + 5, t.at[1], t.at[2]] }
      return t
    },
    async spawn(making) {
      asked ??= tick
      if (delay) await new Promise(resolve => { finish = resolve })
      return spawn(making)
    },
    place(t, pos, rot) { assert.ok(core.living_place(t.id, ...pos, ...rot)) },
    kick(t, dv) {
      kicks.push([tick, t.id, ...dv, t.state?.horizontalSpeed])
      if (fifo) pendingKicks.push([t.id, ...dv])
      else assert.ok(core.living_kick(t.id, ...dv))
    },
    hit(t, at, n, speed, push, by) { hits.push([tick, t.id, n[0], n[2], speed, by]) },
  }
  const vehicles = new VehicleTable()
  const tc = createTrafficShared({
    alive, input: { held: () => false }, shocks: [], clock: () => tick * h,
    onPlayerCollision: speed => { closing ??= speed; costs.push([tick, speed]) },
    onCrash: e => crashes.push([tick, e.thingId, e.carId, e.speed, e.woke, e.answered === true]),
  }, DEFAULT_STREET_PLACE_CONFIG, vehicles, { markSlotTaken() {} }, {
    wakesCoarseHero: () => true, isHuskModel: () => false, wakeParts: () => [],
    ownWheelsOf: () => undefined, hide() {}, show() {},
  }, { getSimTime: () => tick * h })
  Object.assign(tc, createTrafficSpawn(tc), createTrafficWake(tc), createTrafficReactive(tc))
  const add = (model, dx, dz, heading, v = 0) => {
    const c = vehicles.alloc({ id: vehicles.activeCount + 1, model, x: x + dx, y: road, z: z + dz, heading, v, paint: -1,
      kind: 'traffic', lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false } })
    tc.traffic.push(c)
  }
  tc.reactiveDrive(1 / hz)
  if (crossing) add(bus, ...crossing.bus)
  if (scrape) add(bus, scrape.dx, 28, 0, busSpeed)
  if (scene === 'bus' || scene === 'street') add(bus, -22.2, 34.3, -0.039)
  if (scene === 'street') {
    add(taxi, 115.8, -74.1, 3.123, 30.1)
    add(parked, 138.2, -107.5, 3.123)
    add(taxi, 221, -76.1, 3.122, 14.8)
    add(fleet('suv'), 206.3, -108.8, 3.122)
  }
  if (chain) {
    add(taxi, 59, -45.8, 3.123, 31.7)
    add(parked, 87.3, -79.3, 3.123)
    add(taxi, 167.1, -47.9, 3.122, 16.2)
    add(fleet('suv'), 155.4, -80.6, 3.122)
  }
  if (scene === 'wake' || delay) add(taxi, 80, 0, 3.123, 30.1)
  let overlap = 0, heldPose = false
  let dz = 0, minZ = 0, maxExtra = 0, priorVz = motion[2]
  for (tick = 1; tick <= (scrape ? 240 : chain ? 78 : 104); tick++) {
    during?.({ tick, asked, core, alive, rider, tc, spawn, vehicles, impacts })
    const last = rider.at
    // The recorded approach releases steering by 533.187 s. Sustained scrapes hold the input.
    core.living_drive(rider.id, scrape?.throttle ?? 1, scrape?.turn ?? (!chain && !crossing && tick <= 24 ? -1 : 0), 0, 0, 0)
    ingest(core.bodies_advance(h))
    assert.equal(core.bodies_last_steps(), 1)
    if (scrape) {
      // Measure at each physics step, including between street updates.
      const gap = tc.obbOverlap(rider.at[0], rider.at[2], rider.front[0], rider.front[2],
        sport.long / 2, sport.wide / 2, x + scrape.dx + busSpeed * tick * h, z + 28, 1, 0, bus.long / 2, bus.wide / 2)
      overlap = Math.max(overlap, -gap)
    }
    const dx = rider.at[0] - last[0], stepZ = rider.at[2] - last[2]
    // Free travel follows post-step speed to f32 precision. At contact,
    // substep integration and overlap correction can both add to this residual.
    const extra = Math.hypot(dx, stepZ) - rider.state.horizontalSpeed * h
    maxExtra = Math.max(maxExtra, Math.abs(extra))
    minZ = Math.min(minZ, rider.at[2] - z)
    if (tick === (chain ? 27 : 52)) dz = rider.at[2] - z
    if (tick % (120 / hz) === 0) {
      if (finish && tick >= asked + delay) {
        finish()
        finish = undefined
        await new Promise(setImmediate)
      }
      tc.landed({})
      tc.allVehicleGrid.clear()
      for (const c of tc.traffic) {
        c.x += c.v * Math.cos(c.heading) / hz
        c.z += c.v * Math.sin(c.heading) / hz
      }
      // The street indexes pending and landing cars too, at their last street pose.
      for (const c of vehicles.records) if (c) tc.allVehicleGrid.insertPoint(c.slotIdx, c.x, c.z)
      // If the game schedules the step first, the pose just received was
      // computed before last frame's kicks, even though it has moved.
      if (fifo && tickFirst) flushKicks()
      tc.reactiveDrive(1 / hz)
      if (fifo && !tickFirst) flushKicks()
      if (scrape && !heldPose && kicks.length > hits.length) {
        // A late worker can leave the same pose on screen for several frames.
        const count = kicks.length
        for (let i = 0; i < Math.ceil(hz * 0.15); i++) tc.reactiveDrive(1 / hz)
        assert.equal(kicks.length, count, 'no repeated separation kicks on a stale pose')
        heldPose = true
      }
      if (tc.pending.size && !finish) await new Promise(setImmediate)
      // A headless spawn has no worker round trip. Keep the minimum measured
      // lag deterministic on a busy host after the first immediate wake.
      if (tc.wakeLags.length && !delay) tc.wakeLag = 0.02
    }
    if (steps) {
      const now = events => events.filter(e => e[0] === tick)
      console.log({ hz, scene, tick, x: rider.at[0] - x, z: rider.at[2] - z, dvz: stepZ / h - priorVz,
        extra, kicks: now(kicks), normals: now(hits), crashes: now(crashes), impacts: now(impacts) })
    }
    priorVz = stepZ / h
  }
  return { overlap, dz, minZ, maxExtra, kicks, hits, crashes, impacts, closing, asked, costs, shocks: tc.crashShocks.length, counted: tc.crashCountStat, speed: rider.state.horizontalSpeed }
}

// One blow throws the car back. What comes after only holds the two apart: no faster than they close, and one cell of
// clearance over two 30 Hz frames. (The rebuilt sport car is 27 cells wide, not 24, and needs some of it.)
const thrownOnce = run => run.hits.length <= 1 && run.kicks.slice(1).every(([, id, vx, vy, vz]) => id === 1 && vy === 0 && Math.hypot(vx, vz) < 15)

const results = []
for (const hz of [30, 60, 120]) {
  const runs = {}
  for (const scene of ['free', 'bus', 'street', 'chain', 'wake', 'late', 'stall']) runs[scene] = await replay(hz, scene)
  const { free, bus, street, chain, late } = runs
  console.log(`${hz} Hz, Z at 533.415 s (cells): free ${free.dz.toFixed(2)}, bus ${bus.dz.toFixed(2)}, street ${street.dz.toFixed(2)},`
    + ` bus kick ${street.kicks[0]?.[4].toFixed(2)} cells/s, chain ${chain.impacts.length} impacts, delayed rider kicks ${late.kicks.filter(k => k[1] === 1).length}`)
  results.push(runs)
}
for (const { free, bus, street, chain, wake, late, stall } of results) {
  assert.equal(free.kicks.length + free.crashes.length + free.impacts.length, 0)
  assert.ok(free.dz > 0, 'the approach still carries the car toward the bus under left steer')
  for (const run of [bus, street]) {
    assert.equal(run.crashes[0][4], false, 'bus stays on its route')
    const [, , vx, vy, vz] = run.kicks[0]
    const [, , nx, nz] = run.hits[0]
    assert.ok(Math.abs(nx + Math.sin(-0.039)) < 1e-6 && Math.abs(nz - Math.cos(-0.039)) < 1e-6)
    assert.ok(run.closing > 0 && Math.abs(vx * nx + vz * nz + 1.25 * run.closing) < 1e-6,
      'only the closing component rebounds with the established 25% restitution')
    assert.ok(Math.abs(vx * nz - vz * nx) < 1e-6 && vy === 0, 'no tangential or vertical launch')
    assert.ok(run.minZ > -sport.wide / 2 && run.dz < free.dz, 'scrape deflects the car without throwing it clear of its own width')
    assert.ok(thrownOnce(run) && run.hits.length === 1, 'thrown back once')
    assert.ok(Math.abs(run.crashes[0][3] - 1.25 * run.closing) < 1e-6, 'a bus brushed at speed is as hard as it threw the car back, not as fast as they went (#2017)')
    assert.deepEqual(run.hits[0][5], [vx, 0, vz], 'its driver feels what it was thrown back by (#2017)')
    assert.equal(run.crashes.length, 1, 'the bus cannot fling the rider into oncoming traffic')
    assert.ok(run.maxExtra < 0.001, 'all travel accounted for by the reported speed')
  }
  assert.equal(street.dz, bus.dz, 'extrapolated pose cannot change the outcome')
  for (const run of [chain, wake, late]) {
    assert.ok(run.kicks.every(k => k[1] !== 1), 'no street kick to the rider before or during a wake')
    assert.equal(run.hits.length, 0, 'damage belongs to the solver contact')
    assert.ok(run.crashes.length > 0 && run.crashes.every(([, by, , , , answered]) => by === 1 && answered), 'of the cars that wake, only what the rider met is told, once it is met')
    assert.ok(run.impacts.some(([, a, b]) => a === 1 && b === 2), 'real rider/taxi impact')
    assert.ok(run.maxExtra < 2, 'no jump beyond the hull separation budget')
  }
  for (const run of [wake, late]) {
    assert.equal(run.kicks.length, 1)
    const [, id, vx, vy, vz] = run.kicks[0]
    assert.equal(id, 2)
    assert.ok(Math.hypot(vx - 30.1 * Math.cos(3.123), vy, vz - 30.1 * Math.sin(3.123)) < 1e-6,
      'traffic joins the solver with its own incoming velocity')
    assert.ok(run.speed < free.speed, 'head-on collision slows the rider')
  }
  assert.ok(late.kicks[0][0] - late.asked >= 5, 'delayed wake held over multiple presentation frames')
  // The crash is the solver's to tell (#2017): when the two touch, as hard as it was, and its cost goes by the same word.
  for (const run of [wake, late]) {
    const met = run.impacts.filter(([, a, b]) => (a === 1 && b === 2) || (a === 2 && b === 1)), worst = Math.max(...met.map(([, a, , , took]) => took[a === 1 ? 0 : 1]))
    assert.equal(run.costs.length, 0, 'the street charges nothing for a car that the solver holds')
    assert.equal(run.crashes.length, worst > 20 ? 1 : 0, `told once, if it was one (${worst})`)
    for (const [tick, by, , speed, , answered] of run.crashes) {
      assert.ok(by === 1 && answered && tick >= met[0][0] && speed <= worst, 'not before they touch, and no harder than it was')
    }
  }
  // At 200 ms even the coarse spawn is stalled. Only fresh travel into the
  // frozen face can be stopped, without building up a rebound from the depth.
  const brakes = stall.kicks.filter(k => k[1] === 1)
  const landed = stall.kicks.find(k => k[1] === 2)
  assert.ok(landed && brakes.length > 0 && brakes.every(([tick, , vx, vy, vz, speed]) =>
    tick < landed[0] && Math.hypot(vx, vz) <= speed + 1e-6 && vy === 0 && vx < 0 && Math.abs(vx * Math.sin(3.123) - vz * Math.cos(3.123)) < 1e-6))
  assert.ok(stall.crashes.length === 1 && stall.costs.length === 1 && stall.crashes[0][0] === brakes[0][0] && !stall.crashes[0][5], 'stopped by a car that has not woken, the crash is told then')
  assert.ok(Math.abs(stall.costs[0][1] - Math.hypot(brakes[0][2], brakes[0][4])) < 1e-6, 'and costs what it took')
  assert.ok(stall.minZ >= 0 && stall.maxExtra < 2, 'stalled wake cannot push the rider sideways or teleport it')
  assert.ok(chain.impacts.some(([, a, b]) => a === 2 && b === 3), 'taxi strikes the next car')
  assert.ok(chain.impacts.some(([, a, b]) => a === 1 && b === 4), 'rider reaches the next oncoming car')
}
{
  // The tuner's old way, to compare: told and charged before the two have touched.
  const run = await replay(60, 'wake', undefined, false, 0)
  assert.ok(run.crashes[0][0] < run.impacts[0][0] && run.costs.length === 1, 'the old answers come ahead of the crash')
}
{
  // It turns away once the taxi has been asked to wake: they never meet, and nobody is told of a crash or runs from one.
  const away = ({ tick, asked, core, rider }) => { if (tick === asked + 1) core.living_kick(rider.id, -600, 0, 120) }
  const run = await replay(60, 'wake', undefined, false, 1, away)
  assert.ok(run.impacts.length + run.crashes.length + run.costs.length + run.shocks + run.counted === 0, `a crash that did not happen (${[run.impacts.length, run.crashes.length, run.costs.length, run.shocks, run.counted]})`)
  // The driver gets out just before they touch: a crash, and people run, but it is nobody's.
  for (const leaves of [12, 13]) {
    const out = await replay(60, 'wake', undefined, false, 1, ({ tick, alive }) => { if (tick === leaves) alive.riding = null })
    assert.ok(out.impacts[0]?.[0] === 13 && out.crashes.length === 0 && out.shocks === 1, `a car with nobody in it commits no crime (${[out.impacts.length, out.crashes.length, out.shocks]}, left in ${leaves}, met in ${out.impacts[0]?.[0] ?? '-'})`)
  }
  // Another car, thrown, runs into the taxi from behind before it has woken, a little before the rider or a little after, and
  // is the one that woke it or not. The rider pays for their own crash, once, when it is their turn.
  for (const [far, first] of [[130, 'the other'], [190, 'the rider']]) {
    const third = ({ tick, core, tc, spawn, vehicles }) => {
      if (tick !== 1) return
      const c = vehicles.alloc({ id: 90, model: parked, x: x + far, y: road, z, heading: Math.PI, v: 0, paint: -1, kind: 'parked', lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false } })
      const thing = spawn({ ...parked, low: [x + far - parked.long / 2, road + 2, z - parked.wide / 2], cells: unrun(parked.body.runs, parked.size.reduce((a, b) => a * b), parked.body.palette) })
      c.lifecycle = { kind: 'thrown', thing, crashedAt: 0 }
      tc.living.add(c)
      core.living_kick(thing.id, -300, 0, 0)
    }
    const run = await replay(60, 'stall', undefined, false, 1, third), stops = (mine) => run.kicks.filter(([, id]) => (id === 1) === mine).map(([tick]) => tick)
    const rider = stops(true)[0], other = stops(false)[0], seen = JSON.stringify({ rider, other, costs: run.costs, crashes: run.crashes, shocks: run.shocks, asked: run.asked })
    assert.ok(rider && other && (other < rider) === (first === 'the other'), `${first} is stopped by it first: ${seen}`)
    assert.ok(run.costs.length === 1 && run.costs[0][0] === rider && run.crashes.length === 1 && run.crashes[0][0] === rider && run.crashes[0][1] === 1, `the rider is charged once, when it is their turn: ${seen}`)
  }
}
const offsets = results.map(({ street }) => street.dz)
// (A slower page finds the bus up to one of its frames later.)
assert.ok(Math.max(...offsets) - Math.min(...offsets) < results[0].street.closing / 30, 'scrape ends within what one 30 Hz frame closes, at every frame rate')

// Maintain throttle or steer into the bus beyond the initial impact.
const scrapes = [
  { heading: 0.03, vx: 150, vz: 4.5, dx: 20, throttle: 1, turn: 0.3 },
  { heading: 0.05, vx: 250, vz: 12.5, dx: 40, throttle: 1, turn: 0 },
  { heading: 0.03, vx: 250, vz: 8, dx: 40, throttle: 1, turn: 0.5 },
  { heading: 0.03, vx: 195, vz: 6, dx: 20, throttle: 0.3, turn: 0.2 },
]
for (const hz of [30, 60, 120]) {
  let worst = 0
  for (const scrape of scrapes) {
    const run = await replay(hz, 'scrape', scrape)
    worst = Math.max(worst, run.overlap)
    assert.ok(run.overlap <= 1, `${hz} Hz turn ${scrape.turn}: bus overlap ${run.overlap} exceeds one cell`)
    assert.ok(run.minZ > -sport.wide / 2, 'continued contact cannot fling the rider away')
    assert.ok(run.kicks.length > run.hits.length && run.hits.length > 0, 'contact persists between impacts')
    assert.equal(run.hits.length, run.crashes.length)
    for (let i = 1; i < run.hits.length; i++) {
      assert.ok((run.hits[i][0] - run.hits[i - 1][0]) * h >= 0.45 - 1e-9, 'damage stays on cooldown')
    }
  }
  console.log(`${hz} Hz, largest sustained bus overlap: ${worst.toFixed(3)} cells`)
}
for (const hz of [30, 60, 120]) {
  for (const scene of ['bus', 'head-on', 'broadside']) {
    const run = await replay(hz, scene, undefined, true)
    assert.ok(thrownOnce(run), `${hz} Hz ${scene}: no second blow from a pre-impact solver answer`)
    const impulse = Math.hypot(...run.kicks[0].slice(2, 5))
    assert.ok(Math.abs(impulse - 1.25 * run.closing) < 1e-6, 'queued contact has 25% restitution')
  }
}
assert.ok(streetCalls.every(call => call[0].includes('getTicking()')), 'both SF paths forward the outstanding tick')
console.log('traffic-impact: 14 scenarios at 3 presentation rates passed')
