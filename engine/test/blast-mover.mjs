// #1924. Run on a quiet desktop after node engine/core/build.ts --release.
// Use the actual Action Slice impact sites, with a fresh world per replay.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'

const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
const { release } = JSON.parse(readFileSync(join(root, 'current.json')))
const wasm = await WebAssembly.compile(readFileSync(join(here, 'page/core.wasm')))
const sites = [[499336, 395, 678826], [499178, 393, 678671], [499112, 428, 679008], [499105, 420, 678928]]

async function replay(targets, radius) {
  const { exports: c } = await WebAssembly.instantiate(wasm)
  // Not openCity (#3229): the bounds below are for the tiles' own solid buildings; the page's city has generated houses with rooms there.
  c.bay_begin()
  c.world_budget(0, 48, 180, 12000)
  for (let x = 199; x <= 201; x++) {
    for (let z = 270; z <= 272; z++) {
      const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${x}_${z}.bay`))
      const ptr = c.bay_room(tile.length)
      new Uint8Array(c.memory.buffer, ptr, tile.length).set(tile)
      assert.ok(c.bay_load())
    }
  }
  c.world_set_focus(499200, 678700)
  c.bodies_set_env(1, 0, 0)
  // bodies_count also counts pending jobs. Count actual bodies from the
  // mover protocol so queued work cannot satisfy the load requirement.
  let detached = 0, peakBodies = 0, steps = 0, worstBlast = 0, worstStep = 0, worstAt
  function consume(n) {
    const words = new Uint32Array(c.memory.buffer, c.bodies_words(), n)
    for (let i = 0; i < n; i += words[i + 1] + 2) {
      // MOVES holds eight words per body, once per simulation call.
      if (words[i] === 5) peakBodies = Math.max(peakBodies, words[i + 1] / 8)
    }
  }
  for (const target of targets) {
    const start = performance.now()
    const words = c.bodies_blast(...target, radius, -1, 1)
    assert.ok(words > 0)
    consume(words)
    if (radius === 12) {
      // Rocket invokes the mover’s secondary 10³ brick check in paged mode.
      const low = target.map(v => (Math.floor(v / 4) - 5) * 4)
      const count = c.bodies_structural_brick_check(...low, 10, 10, 10)
      assert.ok(count >= 0)
      detached += count
      if (count > 0) consume(c.bodies_flush())
    }
    worstBlast = Math.max(worstBlast, performance.now() - start)
    for (let tick = 0; tick < 100; tick++) {
      const at = performance.now()
      const n = c.bodies_advance(1 / 30)
      const ms = performance.now() - at
      if (ms > worstStep) { worstStep = ms; worstAt = { target, tick } }
      consume(n)
      steps += c.bodies_last_steps()
    }
  }
  // Include the tail. A stalled support job or an undrained rubble queue
  // must not turn a slow answer into a passing benchmark.
  let drainTicks = 0
  while (c.bodies_count() && drainTicks < 30 * 60) {
    const at = performance.now()
    c.bodies_advance(1 / 30)
    const ms = performance.now() - at
    if (ms > worstStep) { worstStep = ms; worstAt = { drainTicks } }
    drainTicks++
  }
  return { radius, detached, peakBodies, steps, worstBlast, worstStep, worstAt, drainTicks, pending: c.bodies_count() }
}

// Warm the compiler, then discard that instance and all of its sector caches.
await replay([[500775, 411, 678532]], 32)
const charge = await replay(sites, 32)
const rocket = await replay(sites, 12)
console.log({ release, charge, rocket })
assert.ok(charge.peakBodies >= 165)
assert.equal(charge.steps, 4 * 100 * sites.length)
assert.ok(rocket.detached > 0)
for (const result of [charge, rocket]) {
  assert.equal(result.pending, 0)
  assert.ok(Math.max(result.worstBlast, result.worstStep) < 1000 / 30, 'one blast or follow-up exceeded a 30 Hz frame')
}
