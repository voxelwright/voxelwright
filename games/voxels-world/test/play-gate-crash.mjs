import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import * as gate from '../../../engine/test/play-gate.mjs'
import { runHighSpeedDriveBeat } from '../../../engine/test/scenarios.mjs'

for (const event of ['crash', 'close']) {
  for (const phase of ['setup', 'drive']) {
    test(`${event} interrupts ${phase} immediately`, { timeout: 500 }, async () => {
      const page = new EventEmitter()
      page.evaluate = async () => true
      page.waitForFunction = () => new Promise(() => {})
      const run = phase === 'setup'
        ? gate.guardRenderer(page, () => page.waitForFunction())
        : runHighSpeedDriveBeat(page, { durationSec: 30 })
      await Promise.resolve() // let the driver start its one-second sleep
      page.emit('console', { text: () => 'last frame' })
      page.emit('pageerror', new Error('lost'))
      const start = performance.now()
      page.emit(event)
      await assert.rejects(run, (error) => {
        assert.equal(error.code, 'renderer-crash')
        assert.equal(error.event, event)
        assert.deepEqual(error.tail, ['last frame', 'pageerror: lost'])
        return true
      })
      assert.ok(performance.now() - start < 100)
      assert.deepEqual(page.eventNames(), [])
    })
  }
}

test('a failed stop cannot turn a crashed target into a null drive', async () => {
  const page = new EventEmitter()
  let calls = 0
  page.evaluate = async () => { if (++calls === 2) throw new Error('Target crashed') }
  await assert.rejects(runHighSpeedDriveBeat(page, { durationSec: 0 }), { code: 'renderer-crash', event: 'protocol' })
})

test('normal teardown after a successful run is ignored', async () => {
  const page = new EventEmitter()
  assert.equal(await gate.guardRenderer(page, async () => 42), 42)
  page.emit('close')
  assert.deepEqual(page.eventNames(), [])
})
