// The owner's demolition of Stockton St (#1924, report bf7a12a3), replayed in Node against the built core.
//   node test/city-demolition.mjs --made                      the check: a made-up city, with bounds (after npm run core)
//   node test/city-demolition.mjs [--bodies 640,240] [--until <s>] [--stop <s of work>]     the real tiles (dist-sf), to measure by
// The rockets are the report's. Of the cuts' eyes five are estimates, and so is how wide each stroke was. `--unpaced` steps as
// the mover did before step-budget.ts, `--fixed <s>` keeps a clock of its own so that runs do the same work, `--log <ms>`
// tells of each slower call, and CORE=<file> runs another core.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stepBudget } from '../page/step-budget.ts'
import { readStepWork } from '../page/step-stats.ts'
import { BUDGETS } from '../page/bay.ts'
import { makeBayPack } from './bay-pack.mjs'
import { here } from './kit.mjs'

const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
const wasm = await WebAssembly.compile(readFileSync(process.env.CORE ?? join(here, 'page/core.wasm')))
/** The thread's own time (ms): what else the machine is doing is not in it. */
const spentHere = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000 }
const STRIKES = [[0, 521088, 400, 668727], [0.9, 521231, 404, 668707], [1.5, 521210, 403, 668711], [2.1, 521113, 398, 668674], [2.6, 521064, 413, 668715], [3, 521065, 412, 668723], [4.1, 521084, 402, 668717], [4.7, 521123, 396, 668705], [5.2, 521157, 391, 668663], [5.9, 521156, 391, 668661], [6.9, 521203, 394, 668639], [7.4, 521218, 386, 668596], [17.4, 521248, 399, 668900], [18.4, 521246, 401, 668886], [19.4, 521241, 402, 668888], [22.5, 521224, 400, 668800], [23.1, 521238, 402, 668822]]
/** When (s after the first rocket), the eye and where the stroke's middle struck (cells). The eyes of the last four are the trace's. */
const CUTS = [[28.1, [521300, 430, 668640], [521410, 456, 668849]], [36, [521290, 430, 668760], [521392, 424, 668962]], [47.8, [521389, 419, 669178], [521326, 439, 669101]], [55.5, [521390, 420, 669100], [521475, 420, 669243]], [59.4, [521400, 421, 669100], [521463, 431, 669237]], [67.3, [521390, 421, 669060], [521459, 456, 669184]], [95.8, [521420, 426, 669266], [521503, 413, 669482]], [99.2, [521412, 421, 669306], [521532, 434, 669534]], [103, [521427, 421, 669297], [521334, 501, 669750]]]
const END = 115, FRAME = 1 / 55
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const unit = (v) => { const l = Math.hypot(...v); return v.map((c) => c / l) }

export async function replay({ bodies, fires = 120_000, keeps = 128, theta = 0.8, log = false, until = END, fixed = 0, stop = Infinity, paced = true, made = false }) {
  const { exports: c } = await WebAssembly.instantiate(wasm)
  const view = (T, at, n) => new T(c.memory.buffer, at, n)
  // Not openCity (#3229): a made-up tile, or the tiles' own solid buildings; the page's city has generated houses with rooms there, which is other work to time.
  c.bay_begin()
  c.world_budget(0, keeps, bodies, fires)
  c.bodies_keep_settle_region(1)
  c.bodies_set_sbv_rubble_batched(1)
  c.bodies_sbv_tier_budget(1)
  const lift = made ? -300 : 0, up = ([x, y, z]) => [x, y + lift, z]
  const load = (tile) => { view(Uint8Array, c.bay_room(tile.length), tile.length).set(tile); assert.ok(c.bay_load()) }
  if (made) load(makeBayPack({ gx0: 520_000, gz0: 667_500, gstep: 10, gw: 251, tstep: 5, tw: 501, buildingsCount: 120, tallEvery: 3 }))
  else for (let x = 206, { release } = JSON.parse(readFileSync(join(root, 'current.json'))); x <= 210; x++) for (let z = 265; z <= 269; z++) {
    const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${x}_${z}.bay`))
    load(tile)
  }
  c.world_set_focus(521300, 668900)
  c.bodies_set_env(1, 0, 0)
  const asks = [...STRIKES.map(([t, ...at]) => ({ t, at: up(at) })), ...CUTS.map(([t, eye, to]) => ({ t, eye: up(eye), to: up(to) }))].sort((a, b) => a.t - b.t)
  // The page's clock: a frame every 18 ms, one step out at a time, at most 0.1 s asked and one more carried.
  let spent = 0, now = 0, owed = fixed, hang = 0, next = 0, worst = 0, peak = 0, peakAwake = 0, hanging = 0, backlog = 0
  const steps = [], pace = stepBudget()
  const timed = (kind, call) => {
    const from = spentHere(), out = call(), ms = spentHere() - from
    if (!fixed) now += ms / 1000
    spent += ms
    const work = readStepWork(c.memory, c.bodies_step_stats())
    peak = Math.max(peak, work?.bodies ?? 0); peakAwake = Math.max(peakAwake, work?.awake ?? 0)
    worst = Math.max(worst, ms); backlog = Math.max(backlog, work?.rubbleLeft ?? 0)
    steps.push({ t: now, kind, ms, bodies: work?.bodies ?? 0, awake: work?.awake ?? 0, substeps: work?.substeps ?? 0 })
    if (log && ms > log) console.log(now.toFixed(2), kind, ms.toFixed(0), JSON.stringify(Object.fromEntries(Object.entries(work ?? {}).filter(([, v]) => v))), (c.memory.buffer.byteLength / 1048576).toFixed(0), 'bits', c.core_mem_stat(4), 'kept', c.core_mem_stat(5), 'all', c.core_mem_stat(6), 'edits', c.core_mem_stat(16))
    return out
  }
  let told = 0
  while (now < until && spent < stop * 1000) {
    const frame = now
    while (next < asks.length && asks[next].t <= now) {
      const a = asks[next++]
      if (a.at) timed('blast', () => {
        c.bodies_blast(...a.at, 12, -1, 1)
        if (c.bodies_structural_brick_check(...a.at.map((v) => (Math.floor(v / 4) - 5) * 4), 10, 10, 10) > 0) c.bodies_flush()
      })
      else {
        const way = unit(a.to.map((v, i) => v - a.eye[i])), across = unit([-way[2], 0, way[0]])
        const h = theta / 2, e1 = way.map((v, i) => v * Math.cos(h) - across[i] * Math.sin(h)), e2 = way.map((v, i) => v * Math.sin(h) + across[i] * Math.cos(h))
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]], up = n[1] < 0 ? n.map((v) => -v) : n
        timed('cleave', () => c.bodies_cleave(...a.eye, ...up, ...e1, ...e2, theta, 1020, 0, 0, 0))
        hanging = 1
      }
    }
    const tick = Math.min(owed, 0.1)
    owed -= tick
    if (tick > 0) timed('tick', () => {
      if (hanging) c.bodies_hang_tick(Math.min(hang, 0.1))
      hang = 0
      const from = spentHere()
      c.bodies_advance(paced ? Math.min(tick, pace.most()) : tick)
      pace.took(c.bodies_last_steps(), spentHere() - from)
      c.bodies_draw_moves(); hanging = c.bodies_hanging()
      c.bodies_sbv_sync()
      if (c.bodies_rubble_stamp_drain() > 2) c.bodies_rubble_stamp_ack(c.bodies_rubble_stamp_batch_id())
    })
    const took = fixed || Math.max(FRAME, Math.ceil((now - frame) / FRAME) * FRAME)
    now = frame + took
    owed = Math.min(owed + took, 0.2); hang = Math.min(hang + took, 0.1)
    while (log && now > told) { const last = steps.slice(-20); console.log('t', told, 'b', last.at(-1)?.bodies, 'aw', last.at(-1)?.awake, 'ms', (last.reduce((s, x) => s + x.ms, 0) / last.length).toFixed(1), 'MB', (c.memory.buffer.byteLength / 1048576).toFixed(0), 'bits', c.core_mem_stat(4), 'mem', [3, 9, 10, 11, 12, 13, 14].map((i) => (c.core_mem_stat(i) / 1048576).toFixed(0)).join(',')); told += 5 }
  }
  const ticks = steps.filter((s) => s.kind === 'tick'), ms = ticks.map((s) => s.ms).sort((a, b) => a - b), at = (q) => ms[Math.floor((ms.length - 1) * q)]
  const busy = ticks.filter((s) => s.awake > bodies * 0.6), gap = busy.length ? busy.reduce((sum, s) => sum + s.ms, 0) / busy.length : 0
  const busyTimes = busy.map((s) => s.ms).sort((a, b) => a - b)
  return { bodies, paced, steps: ticks.length, busy: busy.length, busyMs: gap, busyP95: busyTimes[Math.floor((busyTimes.length - 1) * 0.95)] ?? 0, perSubstep: busy.reduce((sum, s) => sum + s.ms, 0) / Math.max(1, busy.reduce((sum, s) => sum + s.substeps, 0)), cuts: steps.filter((s) => s.kind === 'cleave').map((s) => Math.round(s.ms)).join(','), p50: at(0.5), p95: at(0.95), p99: at(0.99), worst, over100: ms.filter((m) => m > 100).length, peak, peakAwake, backlog, mb: c.memory.buffer.byteLength / 1048576, all: steps }
}

if (process.argv[1]?.endsWith('city-demolition.mjs') && process.argv.includes('--made') && !arg('bodies')) {
  const { maxBodies: bodies, maxFires: fires, moverKeeps: keeps } = BUDGETS.ultra
  const told = await replay({ bodies, fires, keeps, made: true, fixed: 0.05 })
  console.log(`ultra, ${bodies} bodies: ${told.peak} at the most, ${told.busy} busy steps of ${told.busyMs.toFixed(0)} ms, 19 in 20 within ${told.busyP95.toFixed(0)} ms, ${(told.backlog / 1e6).toFixed(2)} M cells of rubble waiting, ${told.mb.toFixed(0)} MB`)
  assert.ok(told.peak > bodies * 0.9, 'the city falls hard enough to fill the cap')
  // (What a cut holds in the air is out of the list while it hangs, and comes back over the cap.)
  assert.ok(told.peak <= bodies * 1.2 && told.peak <= 288, `${told.peak} loose bodies`)
  // Asked for 30 times a second; a checker's machine may be half as fast again as slow, and no slower than 20 a second.
  assert.ok(told.busy >= 200, `only ${told.busy} busy steps: nothing is measured by so few`)
  assert.ok(told.busyMs <= 50, `a busy step took ${told.busyMs.toFixed(0)} ms of the thread's own time`)
  // A step moves the world on by 0.1 s at the most: one that takes longer cannot keep up, however it averages out.
  assert.ok(told.busyP95 <= 100, `one busy step in 20 took over ${told.busyP95.toFixed(0)} ms`)
  // Three queues of 512 Ki cells, and what one step adds.
  assert.ok(told.backlog <= 3 * (1 << 19) + 200_000, `${told.backlog} cells wait to be laid`)
  assert.ok(told.mb <= 340, `the mover's core grew to ${told.mb.toFixed(0)} MB`)
  console.log('city-demolition: ok')
} else if (process.argv[1]?.endsWith('city-demolition.mjs')) {
  for (const bodies of (arg('bodies') ?? String(BUDGETS.ultra.maxBodies)).split(',').map(Number)) {
    const { all, ...told } = await replay({ bodies, log: Number(arg('log') ?? 0), fixed: Number(arg('fixed') ?? 0), until: Number(arg('until') ?? END), stop: Number(arg('stop') ?? Infinity), keeps: Number(arg('keeps') ?? 128), paced: !process.argv.includes('--unpaced'), made: process.argv.includes('--made') })
    console.log(JSON.stringify(told, (_, v) => typeof v === 'number' ? Math.round(v * 10) / 10 : v))
  }
}
