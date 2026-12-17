import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import * as gate from '../../../../engine/test/play-gate.mjs'
import { runHighSpeedDriveBeat } from '../../../../engine/test/scenarios.mjs'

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

test('a page already closed never starts setup', async () => {
  const page = new EventEmitter()
  page.isClosed = () => true
  await assert.rejects(gate.guardRenderer(page, () => assert.fail('setup ran')), { code: 'renderer-crash', event: 'close' })
  assert.deepEqual(page.eventNames(), [])
})

test('a silent hang expires without claiming a crash', { timeout: 500 }, async () => {
  const page = new EventEmitter()
  await assert.rejects(gate.guardRenderer(page, () => new Promise(() => {}), 10), { code: 'renderer-timeout' })
  assert.deepEqual(page.eventNames(), [])
})

// Exercise the CLI entry point too. Awaiting main at module scope would deadlock
// the dynamic scenarios import before the chase ever reaches the renderer.
test('chase setup crash exits 3 and closes the browser', () => {
  const harness = `
    import { registerHooks } from 'node:module'
    import { EventEmitter } from 'node:events'
    const page = new EventEmitter()
    Object.assign(page, {
      async goto() {}, async waitForFunction() {},
      async evaluate(fn) {
        if (fn.name === 'bootFailure') return null
        if (String(fn).includes('explore')) return false
        if (String(fn).includes('scenarios?.setup')) {
          page.emit('crash')
          return new Promise(() => {})
        }
        return {}
      },
    })
    globalThis.fakeBrowser = {
      async close() { console.log('browser closed') },
      async newContext() { return { async addInitScript() {}, async newPage() { return page } } },
    }
    registerHooks({ load(url, context, next) {
      const result = next(url, context)
      if (!url.endsWith('/test/kit.mjs')) return result
      return { ...result, source: result.source + '\\nturn = quiet = async () => () => {}; launchChrome = async () => globalThis.fakeBrowser' }
    } })
  `
  const cli = fileURLToPath(new URL('../../../../engine/test/play-gate.mjs', import.meta.url))
  const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(harness), cli, '--url', 'http://localhost/'], { encoding: 'utf8', timeout: 5000 })
  assert.equal(run.status, 3, run.error?.message ?? run.stderr)
  assert.match(run.stderr, /"code":"renderer-crash","event":"crash"/)
  assert.match(run.stdout, /browser closed/)
})
