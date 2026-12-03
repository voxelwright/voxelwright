import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDirectorCommand } from '../page/connect.ts'
import { readPillarAsk } from '../page/link.ts'
import { createExtraction, createLivingCity } from '../rules/living-city.mjs'
import { miniGameCommands, miniGameRun } from '../rules/run.mjs'

test('firsthand news reaches a second listener with its attribution intact', () => {
  const heard = []
  const city = createLivingCity({ kind: () => 0, onBulletin: item => heard.push(item) })
  city.registerNpc('witness', { pos: [0, 0, 0], lod: 3 })
  city.registerNpc('neighbor', { pos: [40, 0, 0], lod: 3 })
  city.memory.recordWitnessed('witness', { id: 'crash', kind: 'crash', district: 'Mission', salience: 1 })
  city.step(1000)
  city.registerNpc('listener', { pos: [80, 0, 0], lod: 3 })
  city.step(11000)
  assert.deepEqual(heard.map(({ eventId, hops, origin }) => [eventId, hops, origin]), [
    ['crash', 1, 'mission'], ['crash', 2, 'mission'],
  ])
})

test('extraction requires the objective and exit before its deadline', () => {
  const start = { op: 'start', blocks: ['0,0', '1,0'], exitBlock: '1,0', objectives: ['parcel'], durationMs: 100 }
  const { extraction } = readPillarAsk({ extraction: start })
  const run = createExtraction(extraction)
  assert.equal(run.advance({ now: 2, block: 'outside', collected: 'parcel' }).phase, 'preparing')
  assert.deepEqual(run.advance({ now: 5, block: '0,0', collected: 'parcel' }), { phase: 'ready', remaining: [], deadline: 105 })
  assert.equal(run.advance({ now: 10, block: '0,0', extract: true }).phase, 'ready')
  assert.equal(run.advance({ now: 15, block: '1,0', extract: true }).phase, 'extracted')
  const late = createExtraction(extraction)
  late.advance({ now: 5, block: '0,0', collected: 'parcel' })
  assert.equal(late.advance({ now: 105 }).phase, 'expired')
  assert.throws(() => readPillarAsk({ extraction: { ...start, objectives: [] } }))
})

test('director only forwards canonical commands within bounds', () => {
  const director = { kind: 'spawn-ramp', x: 2, z: 3, yaw: 1 }
  assert.deepEqual(readPillarAsk({ director: { ...director, blast: true } }), { director })
  for (const bad of [{ ...director, x: Infinity }, { ...director, yaw: 9 }, { kind: 'blast' }, null]) {
    assert.equal(readDirectorCommand(bad), null)
    assert.throws(() => readPillarAsk({ director: bad }))
  }
})

test('installed mini-game rules advance on host time and vehicle contact', () => {
  const rules = []
  const commands = miniGameCommands((owner, rule) => { assert.equal(owner, 'race'); rules.push(rule) })
  for (const rule of [
    { kind: 'risingFlood', height: 2, rate: 3 }, { kind: 'timedScore', interval: 2, points: 5 },
    { kind: 'extraction', seconds: 2, x: 3, z: 1, radius: 1 },
  ]) commands.get(rule.kind)({ id: 'race' }, rule)
  const run = miniGameRun(rules)
  const car = { id: 'car', x: 3, y: 0, z: 1 }
  assert.deepEqual(run.tick(1, [car]), [{ kind: 'risingFlood', height: 5 }])
  assert.deepEqual(run.tick(1, [car]), [{ kind: 'risingFlood', height: 8 }, { kind: 'score', points: 5 }, { kind: 'extract', vehicle: 'car' }])
  assert.deepEqual(run.tick(1, [car]), [{ kind: 'risingFlood', height: 11 }])
  assert.throws(() => readPillarAsk({ minigame: { rules: [{ kind: 'timedScore', interval: 0, points: 5 }] } }))
})
