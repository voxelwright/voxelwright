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
    // What asked for the builds (#1924): never more than were built.
    const asked = now.contactBuilds + now.supportBuilds + now.farBuilds + now.tallBuilds + now.breakBuilds + now.restBuilds
    assert.ok(asked <= now.sectorBuilds, JSON.stringify(now))
    // A tall solve's box is 768 x 256 x 768 cells, in blocks of 8.
    assert.equal(now.tallCells, 96 * 32 * 96 * now.tallSolves, JSON.stringify(now))
    for (const name of STEP_STATS_FIELDS) total[name] = Math.max(total[name], now[name])
  }
  for (const name of ['bodies', 'awake', 'contacts', 'voxelQueries', 'supportJobs', 'supportDone', 'solveSlices', 'gatherSlices', 'coldSectors', 'sectorBuilds', 'solveCells', 'tallColumns', 'tallSolves', 'tallCells', 'supportBuilds', 'edits', 'rested'])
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
  const core = { ...real, bodies_advance: held(real.bodies_advance), bodies_flush: held(real.bodies_flush), bodies_blast: held(real.bodies_blast), bodies_carve_sphere: held(real.bodies_carve_sphere) }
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

  // A slow blast tells what it did, not the step before it (#1924): its own counts, with no substeps.
  const blasted = await ask({ blast: [0, 60, 0], radius: 16 })
  assert.ok(blasted.timing.stages?.work, 'a slow blast carries its counts')
  assert.equal(blasted.timing.stages.work.substeps, 0, 'a blast moves no time on')
  assert.ok(blasted.timing.stages.work.edits > 0, JSON.stringify(blasted.timing.stages.work))
  // So does a slow shot or cut, whatever it did (here nothing: no such body).
  const cut = await ask({ combat: { op: 'carveSphere', body: 999_999, at: [0, 0, 0], radius: 1 } })
  // Its own: no voxel query or pair point of the step before, and the support queue as it found it.
  const did = cut.timing.stages?.work
  assert.deepEqual([did?.substeps, did?.edits, did?.voxelQueries, did?.pairPoints], [0, 0, 0, 0], JSON.stringify(did))
  assert.equal(did.supportJobs, did.supportLeft, JSON.stringify(did))

  // An ask that only flushes has laps but no counts of its own: the last step's are not told again.
  const flushed = await ask({ tick: 0, repair: 4_000_000 })
  assert.ok(flushed.timing.stages, 'a slow flush has its laps')
  assert.equal(flushed.timing.stages.work, undefined)
}
console.log('step-stats: the counts are read off the built core and a slow mover step tells them')

// Optional city replay (#1924). Same budgets, tile window and advance calls as
// bodies/tests/captured.rs. Run with --barrage after building the release core.
if (process.argv.includes('--barrage')) {
  const { createHash } = await import('node:crypto')
  const root = join(engine, 'dist-sf/sf')
  const { release } = JSON.parse(readFileSync(join(root, 'current.json')))
  const runs = [
    ['phone', [2, 10, 48, 1200], [[502383, 485, 678123, 12], [501526, 489, 678430, 12], [501392, 504, 678226, 32], [501178, 530, 678242, 32]]],
    ['desktop1', [0, 48, 160, 6000], [[499217, 400, 678875, 12], [499253, 475, 678580, 12], [499443, 506, 678365, 32], [493171, 512, 679330, 32]]],
    ['desktop2', [0, 48, 160, 6000], [[500702, 422, 678497, 12], [500924, 452, 678507, 12], [500345, 528, 678758, 32], [500647, 407, 678707, 32]]],
  ]
  async function replay(name, budget, hits, pass) {
    const core = await make()
    core.bay_begin()
    core.world_budget(...budget)
    // As the mover tells a desktop core (mover.ts `applyBudget`): the support region is made now, not mid-fight.
    core.bodies_keep_settle_region(budget[0] === 0 ? 1 : 0)
    const hash = createHash('sha256')
    const record = (n) => {
      const address = core.bodies_words()
      hash.update(new Uint8Array(core.memory.buffer, address, n * 4))
    }
    const held = new Set()
    for (const [x, , z] of hits) {
      for (let tx = Math.floor((x - 1196) / 2500); tx <= Math.floor((x + 1196) / 2500); tx++) {
        for (let tz = Math.floor((z - 1196) / 2500); tz <= Math.floor((z + 1196) / 2500); tz++) {
          const file = `${tx}_${tz}.bay`
          if (held.has(file)) continue
          held.add(file)
          const tile = readFileSync(join(root, 'releases', release, 'tiles/0', file))
          const ptr = core.bay_room(tile.length)
          new Uint8Array(core.memory.buffer, ptr, tile.length).set(tile)
          assert.ok(core.bay_load())
        }
      }
    }
    core.world_set_focus(hits[0][0], hits[0][2])
    core.bodies_set_env(1, 0, 0)
    let worst = 0, tick = 0, over = 0, growth = 0, grownAt = 0, slowest = 0, capMs
    const bytes = () => core.memory.buffer.byteLength
    // Blast + structural check + flush form one mover reply, separate from advance.
    const measureGrowth = (before, action) => {
      const delta = bytes() - before
      if (delta > growth) { growth = delta; grownAt = [action, tick] }
    }
    const advance = (n) => {
      for (let i = 0; i < n; i++, tick++) {
        const before = bytes()
        const from = process.hrtime.bigint()
        const words = core.bodies_advance(1 / 30)
        const ms = Number(process.hrtime.bigint() - from) / 1e6
        record(words)
        if (ms > worst) { worst = ms; slowest = tick }
        if (ms > 33) over++
        measureGrowth(before, 'advance')
        if (name === 'desktop1' && pass === 8 && tick === 399) {
          const counts = work(core)
          assert.deepEqual([counts.bodies, counts.born, counts.rubbleLeft], [160, 64, 30495],
            `Body-cap fixture from city 28814519bec3 at tick 399, running ${release}`)
          capMs = ms
        }
      }
    }
    for (const [x, y, z, r] of hits) {
      const before = bytes()
      core.world_set_focus(x, z)
      const words = core.bodies_blast(x, y, z, r, -1, 1)
      record(words)
      if (!pass) assert.ok(words > 0)
      if (r === 12) {
        const low = [x, y, z].map(v => (Math.floor(v / 4) - 5) * 4)
        if (core.bodies_structural_brick_check(...low, 10, 10, 10) > 0) record(core.bodies_flush())
      }
      measureGrowth(before, 'blast')
      advance(90)
    }
    advance(600)
    const result = { name, pass, worst, slowest, over, peak: bytes(), growth, grownAt, capMs, hash: hash.digest('hex') }
    console.log(JSON.stringify(result))
    return result
  }
  await replay('warm', runs[1][1], [[500775, 411, 678532, 32]], -1)
  const desktop = []
  for (const [name, budget, hits] of runs) {
    const hashes = []
    for (let j = 0; j < 12; j++) {
      const d = k => ((j * 7 + k * 5) % 9) - 4
      const result = await replay(name, budget, hits.map(([x, y, z, r], i) =>
        j ? [x + d(i), Math.floor(y + d(i + 3) / 2), z + d(i + 6), r] : [x, y, z, r]), j)
      // The original 12-pass sweep repeats offsets 1 and 2 after nine passes.
      if (j > 9) assert.equal(result.hash, hashes[j - 9], `${name} replay diverged on pass ${j}`)
      hashes.push(result.hash)
      if (name !== 'phone') desktop.push(result)
    }
  }
  // A 128 MiB mover envelope. The solver kept whole for a desktop and the cells `shatter` and `sitting` hold in four
  // bytes leave 8.75 MiB as the worst tick (a tower coming loose as bodies). Before them it was 15.1 MiB (#1924).
  const mib = 1024 * 1024
  const peak = Math.max(...desktop.map(r => r.peak))
  const growth = Math.max(...desktop.map(r => r.growth))
  assert.ok(peak <= 112 * mib && growth <= 10 * mib, JSON.stringify({ release, peak, growth }))
}
