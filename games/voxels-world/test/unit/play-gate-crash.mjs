import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { demolitionShots, judgeDemolition } from '../../../../engine/test/demolition-sites.mjs'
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
const runCli = (answers) => {
  const harness = `
    import { registerHooks } from 'node:module'
    import { EventEmitter } from 'node:events'
    const page = new EventEmitter()
    Object.assign(page, {
      async goto() {}, async waitForFunction() {},
      async evaluate(fn) {
        if (fn.name === 'bootFailure') return null
        if (String(fn).includes('explore')) return false
${answers}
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
  // The browser is a fake one: a CPU slot of the heavy queue, which play-gate.mjs refuses, may run this (#3004).
  const env = { ...process.env }
  delete env.VW_HEAVY_CLASS
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(harness), cli, '--url', 'http://localhost/'], { env, encoding: 'utf8', timeout: 5000 })
}

test('chase setup crash exits 3 and closes the browser', () => {
  const run = runCli(`
        if (String(fn).includes('scenarios?.setup')) {
          page.emit('crash')
          return new Promise(() => {})
        }`)
  assert.equal(run.status, 3, run.error?.message ?? run.stderr)
  assert.match(run.stderr, /"code":"renderer-crash","event":"crash"/)
  assert.match(run.stdout, /browser closed/)
})

// The hang of 2026-12-16 (#1878): with `process.exit(await main())` at module scope the chase's own import of scenarios.mjs
// waited for play-gate.mjs to finish loading, and that for the chase. No page was ever asked to set anything up. A gate
// that can load its chase asks the page for the setup, and a setup that fails is said in seconds.
test('the chase reaches the page to set itself up', () => {
  const run = runCli(`
        if (String(fn).includes('scenarios?.setup')) return true
        if (String(fn).includes('scenarios.setup(')) { console.log('setup asked of the page'); return { ok: false } }`)
  assert.equal(run.status, 3, run.error?.message ?? run.stderr)
  assert.match(run.stdout, /setup asked of the page/)
  assert.match(run.stderr, /the night police chase could not be set up/)
})

test('demolition needs a full volley, real hits and the gap budget of the chosen tier', () => {
  const shots = demolitionShots('tower')
  assert.equal(shots.length, 50)
  assert.equal(demolitionShots('shops').length, 50)
  assert.equal(new Set(shots.map(s => s.target[1])).size, 3)
  const full = { fired: 50, blasts: 50 }
  for (const [preset, limit] of Object.entries({ ultra: 25, med: 50, high: 50, min: 150 })) {
    assert.deepEqual(judgeDemolition('tower', full, preset, [limit]).failures, [])
    assert.equal(judgeDemolition('tower', full, preset, [limit + 0.1]).failures[0].rule, 'demolition-gap')
  }
  for (const result of [undefined, { fired: 49, blasts: 48 }, { fired: 50, blasts: 24 }]) {
    assert.equal(judgeDemolition('drive', result, 'ultra', [16.7]).failures[0].rule, 'demolition')
  }
})

test('a smooth volley still fails when simulation or streaming breaks', () => {
  for (const kind of ['worker_lost', 'paged_stall', 'asleep_unsupported']) {
    const full = { fired: 50, blasts: 50, alerts: [kind] }
    assert.deepEqual(judgeDemolition('drive', full, 'ultra', [16.7]).failures.map(f => f.rule), [kind])
  }
})
