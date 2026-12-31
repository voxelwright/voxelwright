// What a visitor's blast, fire or ball may break in a shared world (#2447): any car, wherever it stands and whoever's it
// is; never what someone else has built, as far as the blast, its fire or the ball reaches. First the rule by itself
// (serve/blast-reach.ts), then as a real server answers it.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blastReaches, FIRE_RUNS, reachesBuilt } from '../serve/blast-reach.ts'
import { serve } from './kit.mjs'

const at = [0, 200, 0], cube = (x) => [x, 200, 0, x + 1, 201, 1]
const built = (x, more) => [{ by: 'bram', box: cube(x), ...more }]
const blast = { blast: at, radius: 12 }, sparks = { ...blast, spark: true }, fire = { ignite: at, radius: 4 }
for (const ask of [blast, sparks, fire, { ball: { from: at, speed: [420, 0, 0], radius: 4, kind: 12 } }]) {
  assert.equal(reachesBuilt(ask, 'ada', built(3, { lives: true })), false, 'a car in the middle of it stops nothing')
  assert.equal(reachesBuilt(ask, 'ada', built(3)), true, 'what someone built there does')
  assert.equal(reachesBuilt(ask, 'bram', built(3)), false, 'their own does not')
  assert.equal(reachesBuilt(ask, 'ada', [{ by: 'bram' }]), true, 'a thing nobody knows the place of is taken to be near')
}
for (const [ask, last, what] of [[blast, blastReaches(12, false), 'a blast'], [sparks, blastReaches(12, true), 'a blast with sparks'], [fire, 4 + FIRE_RUNS, 'a fire']]) {
  assert.equal(reachesBuilt(ask, 'ada', built(last)), true, `${what} reaches ${last} cells`)
  assert.equal(reachesBuilt(ask, 'ada', built(last + 1)), false, `${what} does not reach ${last + 1}`)
}
assert.ok(blastReaches(12, true) > blastReaches(12, false), 'sparks reach further than the blast that made them')
// A ball goes where it is thrown: along its way and where it comes down, not to the side of it or behind.
const thrown = (speed) => ({ ball: { from: [0, 300, 0], speed, radius: 4, kind: 12 } }), house = (x, y, z) => [{ by: 'bram', box: [x, y, z, x + 20, y + 20, z + 20] }]
assert.equal(reachesBuilt(thrown([420, 0, 0]), 'ada', house(580, 200, -10)), true)
assert.equal(reachesBuilt(thrown([420, 0, 0]), 'ada', house(580, 200, 60)), false)
assert.equal(reachesBuilt(thrown([-420, 0, 0]), 'ada', house(580, 200, -10)), false)
assert.equal(reachesBuilt(thrown([420, 0, 0]), 'ada', house(5000, 200, -10)), false)

const dir = mkdtempSync(join(tmpdir(), 'blast-reach-'))
const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
try {
  const post = (body) => fetch(server.url + '/world/ask', { method: 'POST', body: JSON.stringify(body) }).then((r) => r.status)
  const as = { things: 4, cells: 1e6, at, reach: 1200 }, ada = (ask) => post({ as, by: 'ada', ...ask })
  const motor = { front: 0, grip: 1, power: 20, top: 10, steer: 1, hover: 0, lift: 0, upright: 1, turns: 1, jump: 0, tough: 20, feet: [] }
  const make = (id, x, controls) => post({ by: 'bram', edit: [1, 1, x, x + 8, 200, 0, 1], release: [x, 200, 0], thing: { id, name: id, at: [x + 4, 200, 0], size: [8, 1, 1], facing: 'north', ...(controls ? { controls } : {}) }, wait: true })
  assert.equal(await make('near-car', 4, { scheme: 'drive', motor }), 202)
  assert.equal(await make('far-car', 900, { scheme: 'drive', motor }), 202)
  assert.equal(await ada(sparks), 202, 'a blast with sparks beside a car, and another car far away')
  assert.equal(await ada(fire), 202, 'a fire there')
  assert.equal(await ada({ ball: { from: at, speed: [420, 0, 0], radius: 4, kind: 12 } }), 202, 'a ball past both')
  // What Bram has built, 200 cells away: as near as the blast's own reach, and one cell further.
  assert.equal(await make('wall', 200), 202)
  const from = (gap, ask) => ada({ ...ask, ...(ask.blast ? { blast: [200 - gap, 200, 0] } : { ignite: [200 - gap, 200, 0] }) })
  for (const [ask, reach, what] of [[blast, blastReaches(12, false), 'a blast'], [sparks, blastReaches(12, true), 'a blast with sparks'], [fire, 4 + FIRE_RUNS, 'a fire']]) {
    assert.equal(await from(reach, ask), 403, `${what} that reaches what Bram built is refused`)
    assert.equal(await from(reach + 1, ask), 202, `${what} just short of it is not`)
  }
  assert.equal(await post({ as, by: 'bram', blast: [204, 200, 0], radius: 12 }), 202, 'Bram may break their own')
  console.log('blast-reach: ok')
} finally { server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
