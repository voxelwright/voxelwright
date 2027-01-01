// Companion to city-demolition.mjs. The same 50 aim points as play-gate, with
// exact impact coordinates instead of live ray hits. Run under heavy gpu --alone.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BUDGETS } from '../page/bay.ts'
import { readStepWork } from '../page/step-stats.ts'
import { give } from '../sf/houses.ts'
import { releaseRules } from '../sf/place-rules.ts'
import { demolitionShots } from './demolition-sites.mjs'
import { arg, here } from './kit.mjs'

const dist = process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')
const module = await WebAssembly.compile(readFileSync(process.env.CORE ?? join(here, 'page/core.wasm')))
const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')))
const dir = dirname(join(dist, 'sf', pointer.manifest))
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const rules = releaseRules(manifest, name => readFileSync(join(dir, name)))
const MB = 1048576
const samples = (list) => {
  const sorted = list.slice().sort((a, b) => a - b)
  return [0.5, 0.95, 0.99, 1].map(p => sorted[Math.ceil(p * list.length) - 1])
}

// A separate core-only probe through the cross section of a narrow (5.55 m
// by 5.35 m) 59 m tower. Count standing material over the cut independently
// of sleeping bodies. No line of sight is implied for the interior shots.
const cut = (u, h, d) => {
  const angle = 1.426, c = Math.cos(angle), s = Math.sin(angle)
  return [522234 + c * u - s * d, 167 + h, 676377 + s * u + c * d].map(Math.round)
}
function section(c, h) {
  let n = 0
  for (let u = 0; u < 56; u++) for (let d = 0; d < 54; d++) {
    const k = c.world_kind(...cut(u, h, d))
    if (k && !(k & 16)) n++ // exclude rubble, kinds.rs
  }
  return n
}

// An independent positive control over a 187 m generated shaft. Remove a
// 2.4 m band except for the original central 5.6 m pier. This is prior damage,
// separate from the 50 gameplay-radius impacts that finish the cut.
const pier = [530697, 1012, 672563]
function preparePier(c) {
  const [x, y, z] = pier
  const rows = []
  const clear = (x0, x1, z0, z1) => rows.push(x + x0, x + x1, y - 12, y + 12, z + z0, z + z1, 0)
  clear(-344, -28, -344, 344)
  clear(28, 344, -344, 344)
  clear(-28, 28, -344, -28)
  clear(-28, 28, 28, 344)
  const ptr = c.edits_room(rows.length + 2)
  new Int32Array(c.memory.buffer, ptr, rows.length + 2).set([5, rows.length / 7, ...rows])
  c.world_edit(-1)
}
function pierSection(c, offset) {
  const [x, y, z] = pier
  let n = 0
  const span = offset ? 336 : 28, step = offset ? 8 : 1
  for (let i = -span; i < span; i += step) for (let j = -span; j < span; j += step) {
    const k = c.world_kind(x + i, y + offset, z + j)
    if (k && !(k & 16)) n++
  }
  return n
}

function run(scene, warm) {
  const c = new WebAssembly.Instance(module).exports
  const shots = scene === 'pier' ? Array.from({ length: 50 }, (_, i) => ({
    target: i === 49 ? pier : [pier[0] - 24 + 8 * (i % 7), pier[1], pier[2] - 24 + 8 * Math.floor(i / 7)],
  })) : scene === 'cut' ? Array.from({ length: 50 }, (_, i) => ({
    target: i === 49 ? cut(28, 77, 27) : cut(4 + 8 * (i % 7), 77, 4 + Math.floor(i / 7) * 8),
  })) : demolitionShots(scene)
  const { maxBodies, maxFires, moverKeeps } = BUDGETS.ultra
  // Not openCity (#3229): a mover's core with the page's budget, and only what is shot at: the generated houses and the nine tiles round them.
  c.bay_begin()
  c.world_budget(0, moverKeeps, maxBodies, maxFires)
  c.bodies_keep_settle_region(1)
  c.bodies_set_sbv_rubble_batched(1)
  c.bodies_sbv_tier_budget(1)
  give(c, rules, c.world_rules_load, 'generated city')
  assert.ok(manifest.houses?.houses && c.whole_house_count() === manifest.houses.houses)
  const [x, , z] = shots[0].target
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const tile = manifest.levels[0].tiles[(Math.floor(x / 2500) + i) + '_' + (Math.floor(z / 2500) + j)]
    if (tile) give(c, readFileSync(join(dir, tile.path)), c.bay_load, tile.path)
  }
  c.world_set_focus(x, z)
  c.bodies_set_env(1, 0, 0)
  if (scene === 'pier') preparePier(c)
  const probe = () => scene === 'pier' ? { cut: pierSection(c, 0), upper: pierSection(c, 448), stump: pierSection(c, -128) }
    : scene === 'cut' ? { cut: section(c, 77), upper: section(c, 510) } : undefined
  const before = probe()
  const times = {}, peak = {}, sum = {}, slowest = {}, counts = {}, stepsWith = {}
  const time = (key, fn) => {
    const before = c.bodies_sector_builds(), start = performance.now(), result = fn()
    const ms = performance.now() - start, builds = c.bodies_sector_builds() - before
    const list = times[key] ??= []
    if (!slowest[key] || slowest[key].ms < ms) slowest[key] = { index: list.length, ms, builds }
    counts[key] = (counts[key] ?? 0) + builds
    list.push(ms)
    return result
  }
  const record = (key, n) => { peak[key] = Math.max(peak[key] ?? 0, n) }
  const memory = () => ({
    wasm: c.memory.buffer.byteLength / MB, scratch: c.core_mem_stat(14) / MB, editRoom: c.core_mem_stat(2) / MB,
    editIndex: c.core_mem_stat(8) / MB, editLog: c.core_mem_stat(16), houses: c.core_mem_stat(21) / MB, built: c.core_mem_stat(22), failed: c.core_mem_stat(23),
    queues: c.core_mem_stat(12) / MB, sectors: c.core_mem_stat(9) / MB,
  })
  let clusters = 0, dropped = 0, firstBorn = null, firstCluster = null, firstTowerSolve = null, end
  const every = 21 // 350 ms at 60 Hz, two 120 Hz solver steps per call
  const last = (shots.length - 1) * every
  for (let tick = 0; tick <= (warm ? 90 : last + 30 * 60); tick++) {
    if (tick <= last && tick % every === 0) {
      const { target: at } = shots[tick / every]
      time('wave', () => c.shockwave_blast(...at, 40, 8, 24))
      time('blast', () => c.bodies_blast(...at, 12, -1, 1))
      if (slowest.blast.index === tick / every) slowest.blast.work = readStepWork(c.memory, c.bodies_step_stats())
      const lo = at.map(v => (Math.floor(v / 4) - 5) * 4)
      const n = time('brick', () => c.bodies_structural_brick_check(...lo, 10, 10, 10))
      assert.ok(n >= 0)
      if (n && firstCluster == null) firstCluster = tick
      clusters += n
      if (n) c.bodies_flush()
    }
    const phase = tick <= last ? 'advance' : 'settle'
    time(phase, () => c.bodies_advance(1 / 60))
    dropped += c.bodies_last_dropped_dt()
    const work = readStepWork(c.memory, c.bodies_step_stats())
    if (slowest[phase].index === times[phase].length - 1) slowest[phase].work = work
    if (work.tallSolves && firstTowerSolve == null) firstTowerSolve = tick
    // Inclusive step times. A tick can contain several of these stages, so
    // these distributions identify spikes but must never be added together.
    for (const key of ['gatherSlices', 'solveSlices', 'farSectors', 'farSolves', 'farReleases', 'tallColumns', 'tallSolves']) {
      if (work[key]) (stepsWith[key] ??= []).push(times[phase].at(-1))
    }
    for (const [key, n] of Object.entries(work)) {
      record(key, n)
      sum[key] = (sum[key] ?? 0) + n
    }
    if (work.born && firstBorn == null) firstBorn = tick
    time('sbv', () => {
      c.bodies_draw_moves()
      c.bodies_sbv_sync()
      if (c.bodies_rubble_stamp_drain() > 2) c.bodies_rubble_stamp_ack(c.bodies_rubble_stamp_batch_id())
    })
    if (tick % every === 0 || tick % 60 === 0) {
      record('unsupported', c.bodies_asleep_unsupported())
      for (const [key, n] of Object.entries(memory())) record(key, n)
    }
    if (tick === last) end = { ...memory(), section: probe() }
  }
  if (warm) return
  const after = probe()
  const result = {
    scene, release: pointer.release, before, after, clusters, firstBorn, firstCluster, firstTowerSolve, dropped,
    slowest, counts, domino: c.bodies_domino_crush_count(),
    stepsWith: Object.fromEntries(Object.entries(stepsWith).map(([key, list]) => [key, { n: list.length, ms: samples(list) }])),
    ms: Object.fromEntries(Object.entries(times).map(([key, list]) => [key, samples(list)])),
    peak, sum, end, after30: memory(),
  }
  console.log(JSON.stringify(result, (_, v) => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v))
  if (scene === 'pier') {
    assert.ok(before.cut && before.upper && before.stump, 'the generated pier and both shaft sections must be present')
    assert.equal(end.section.cut, 0, 'rockets must take out the last pier')
    assert.equal(after.upper, 0, 'an upper storey is still standing over the severed pier')
    assert.equal(after.stump, before.stump, 'the cut took part of the lower storeys with it')
  }
}
const scene = arg('scene', 'tower')
const runs = Number(arg('runs', '3'))
assert.ok(Number.isInteger(runs) && runs > 0)
run(scene, true)
for (let i = 0; i < runs; i++) run(scene, false)
