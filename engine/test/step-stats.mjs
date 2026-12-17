// A slow step says what it was slow at (#1924): the core's counts of an `advance` (bodies/stats.rs) and the mover's
// laps round its calls (page/step-stats.ts), in Node with no GPU and no browser: the built core, and the real mover.ts
// under a fake `self`.
//   node test/step-stats.mjs      (after npm run core)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readStepWork, STEP_STATS_FIELDS } from '../page/step-stats.ts'

const engine = new URL('..', import.meta.url).pathname
const wasm = await WebAssembly.compile(readFileSync(join(engine, 'page/core.wasm')))
const make = async () => (await WebAssembly.instantiate(wasm, {})).exports
/** A charge low in one of the procedural city's towers: it cuts the tower loose. */
const CHARGE = [0, 90, 0]
const work = (core) => readStepWork(core.memory, core.bodies_step_stats())

// ── The core's counts ──
{
  const core = await make()
  assert.equal(core.bodies_step_stats(), 0, 'no solver yet: no counts')
  assert.equal(readStepWork(core.memory, 0), undefined)
  assert.equal(core.bodies_sector_builds(), 0)
  assert.ok(core.bodies_blast(...CHARGE, 24, -1, 1) > 0)
  const total = Object.fromEntries(STEP_STATS_FIELDS.map((name) => [name, 0]))
  for (let tick = 0; tick < 90; tick++) {
    const builds = core.bodies_sector_builds()
    core.bodies_advance(1 / 30)
    const now = work(core)
    assert.equal(now.substeps, core.bodies_last_steps())
    assert.ok(now.awake <= now.bodies)
    assert.equal(now.sectorBuilds, core.bodies_sector_builds() - builds)
    for (const name of STEP_STATS_FIELDS) total[name] = Math.max(total[name], now[name])
  }
  for (const name of ['bodies', 'awake', 'contacts', 'voxelQueries', 'supportJobs', 'supportDone', 'solveSlices', 'gatherSlices', 'coldSectors', 'sectorBuilds', 'solveCells', 'tallColumns', 'tallSolves', 'edits', 'rested'])
    assert.ok(total[name] > 0, `${name} was counted over the collapse`)
  // Counts are of one call alone: an ask that moves no time on leaves none behind it.
  core.bodies_advance(0)
  assert.deepEqual(Object.values(work(core)).filter((v) => v !== 0), [])
  core.bodies_advance(Number.NaN)
  assert.equal(work(core).substeps, 0)
  // A new solver is not told the forgotten one's last step.
  core.bodies_blast(...CHARGE, 24, -1, 1)
  core.bodies_advance(1 / 30)
  assert.ok(work(core).substeps > 0)
  core.world_forget()
  core.bodies_flush()
  assert.deepEqual(Object.values(work(core)).filter((v) => v !== 0), [])

  // The overhead of reading them, on the only path that does: a slow step.
  const reads = 10_000
  const from = performance.now()
  for (let i = 0; i < reads; i++) work(core)
  const each = (performance.now() - from) / reads
  assert.ok(each < 0.1, `reading the counts took ${each} ms`)
}

// ── The mover tells them with a slow step, and with no other ──
{
  const real = await make()
  // The mover's clock, held by the test: no time passes but a microsecond a reading and what a step is held for, so a
  // loaded machine cannot make a quick step slow.
  let clock = 0, slow = 0
  performance.now = () => (clock += 0.001)
  const held = (step) => (...args) => {
    const n = step(...args)
    clock += slow
    return n
  }
  const core = { ...real, bodies_advance: held(real.bodies_advance), bodies_flush: held(real.bodies_flush) }
  globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
  WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
  const posted = []
  globalThis.self = { onmessage: null, addEventListener() {}, postMessage: (m) => posted.push(m), close() {} }
  await import('../page/mover.ts')
  const ask = async (data) => {
    const before = posted.length
    self.onmessage({ data })
    for (let i = 0; i < 400; i++) {
      const answer = posted.slice(before).find((m) => m.words && m.timing)
      if (answer) return answer
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.fail(`no answer to ${JSON.stringify(data)}: ${JSON.stringify(posted.slice(before))}`)
  }

  const idle = await ask({ tick: 1 / 30 })
  assert.equal(idle.failed, undefined)
  assert.equal(idle.timing.stages, undefined, 'a quick step carries no stages')
  await ask({ blast: CHARGE, radius: 24 })
  slow = 35
  const answer = await ask({ tick: 1 / 30 })
  assert.equal(answer.failed, undefined)
  const { stages } = answer.timing
  assert.ok(stages, 'a slow step carries its stages')
  assert.ok(stages.stepWasmMs >= 35, `the lap round the core's step: ${stages.stepWasmMs}`)
  const laps = ['ordersMs', 'stepWasmMs', 'wordsMs', 'displayMs', 'poseCopyMs', 'countMs', 'lookMs', 'sbvMs']
  const lapped = laps.reduce((sum, name) => sum + stages[name], 0)
  assert.ok(laps.every((name) => stages[name] >= 0) && lapped <= answer.timing.ms, `the laps lie within the ask: ${lapped} of ${answer.timing.ms}`)
  assert.ok(stages.work.bodies > 0 && stages.work.substeps > 0, JSON.stringify(stages.work))
  assert.ok(stages.sectorBuilds >= stages.work.sectorBuilds)
  assert.ok(stages.grownBytes >= 0 && stages.spinMs > 0 && stages.spinBestMs > 0 && stages.spinBestMs <= stages.spinMs)

  // An ask that only flushes has laps but no counts of its own: the last step's are not told again.
  const flushed = await ask({ tick: 0, repair: 4_000_000 })
  assert.ok(flushed.timing.stages, 'a slow flush has its laps')
  assert.equal(flushed.timing.stages.work, undefined)
}
console.log('step-stats: the counts are read off the built core and a slow mover step tells them')
