// What was placed in the city by hand keeps its roof when a building selection changes the one under it
// (sf/placed-things.mjs, #2580). On a made-up survey of one building;
// the city's own records are asked in games/voxels-world/test/placed-things.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkPlacedThings, harmed, ofCells, settling } from '../sf/placed-things.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'
import { give, openCore } from '../sf/houses.mjs'
import { landmarksBin } from '../sf/landmarks.mjs'
import { tunnelsBin } from '../sf/tunnels.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const offline = readFileSync(join(import.meta.dirname, '../page/core.wasm'))
const rules = placeRulesBin(), landmarks = landmarksBin(), tunnels = tunnelsBin()
// The native writer's output for the building below, from [200, 200] to [400, 400] on ground at 140 (bay/tests/towers.rs):
// a podium to 228, a shaft over [245, 245] to [355, 355] up to 657, and a cap.
const TOWERS = Buffer.from('VFdSMQEAAADIQAYyAEQGgIwABAACABgAAMgIAADICMgAACjIAP8AWAAABAUCLQAtAJsALQCbAJsALQCbAA==', 'base64')

/** One flat tile with one 20 m building, on disk. */
function survey(t) {
  const out = [], i32 = (...v) => out.push(Buffer.from(new Int32Array(v).buffer)), i16 = (v, n) => out.push(Buffer.from(new Int16Array(n).fill(v).buffer))
  i32(0x31594142, 0, 0, 2500, 50, 51, 0, 0, 20, 126, 0, 0, 1, 4, 0, 0)
  i16(140, 51 * 51)
  // The surveyed surface: the building's flat top at 300, the ground elsewhere.
  const top = new Int16Array(126 * 126).fill(140)
  for (let j = 10; j <= 20; j++) for (let i = 10; i <= 20; i++) top[j * 126 + i] = 300
  out.push(Buffer.from(top.buffer), Buffer.alloc(2 * 126 * 126))
  i32(0, 4, 776, 776, 30 | (26 << 8) | (1 << 16), 140); i32(200, 200, 3, 400, 200, 1, 400, 400, 1, 200, 400, 5)
  const tile = Buffer.concat(out), dir = mkdtempSync(join(tmpdir(), 'placed-')), path = 'tiles/0/0_0.bay'
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'tiles/0'), { recursive: true }); writeFileSync(join(dir, path), tile)
  const level = { size: 2500, tiles: { '0_0': { path, bytes: tile.length, sha256: sha(tile) } } }
  const core = openCore(offline)
  give(core, rules, core.world_rules_load, 'rules'); give(core, tile, core.bay_load, 'tile')
  return { dir, path, level, roof: core.feet_at(222, 280), ask: (things, section = TOWERS) => checkPlacedThings(dir, level, rules, Buffer.concat([rules, section]), offline, [], landmarks, tunnels, things) }
}
/** A sign of cells: a post at (x, z) from 2 under `foot`, and a panel `reach` cells along x over it. */
const sign = (id, x, z, foot, reach = 4) => ofCells(id, [x, x + 4, foot - 2, foot + 20, z, z + 4, x, x + reach, foot + 20, foot + 40, z, z + 4], foot + 20)

test('a sign whose roof goes is refused, and one the change does not touch is not', async t => {
  const { roof, ask } = survey(t)
  assert.notEqual(roof, 229, 'the tower would change nothing here')
  await assert.rejects(ask([sign('on the podium', 215, 280, roof)]), /on the podium loses what it stands on \(16 of 16 places\)/)
  // Right beside the changed building, on the ground: near is no harm.
  assert.equal(await ask([sign('at its wall', 404, 280, 141)]), 1)
  // The same sign on the same roof with nothing selected.
  assert.equal(await ask([sign('on the podium', 215, 280, roof)], Buffer.alloc(0)), 1)
})

test('a sign the new building grows into is refused, though its post still stands', async t => {
  const { roof, ask } = survey(t)
  const over = (id, reach) => ofCells(id, [180, 184, 139, roof + 60, 280, 284, 180, 180 + reach, roof + 60, roof + 80, 280, 284], roof + 60)
  await assert.rejects(ask([over('over the shaft', 120)]), /over the shaft is inside the new building \(\d+ cells\)/)
  // It ends short of the shaft: over the podium there is still air.
  assert.equal(await ask([over('short of it', 60)]), 1)
})

test('every fault is told at once', async t => {
  const { roof, ask } = survey(t)
  await assert.rejects(ask([sign('first', 215, 280, roof), sign('at its wall', 404, 280, 141), sign('second', 215, 300, roof)]), e => {
    assert.match(e.message, /first loses/); assert.match(e.message, /second loses/); assert.doesNotMatch(e.message, /at its wall/); return true
  })
})

test('a thing that finds its own ground may follow it, and is refused where it cannot', async t => {
  const { roof, ask } = survey(t)
  const thing = most => settling('thing', [215, roof, 280], [4, 4], core => { const g = core.feet_at(215, 280); return Math.abs(g - roof) < most ? g : roof })
  assert.equal(await ask([thing(Infinity)]), 1)
  await assert.rejects(ask([thing(1)]), /thing loses what it stands on/)
})

test('nothing to ask, or nothing to be sure of', async t => {
  const { ask, dir, path, level } = survey(t)
  assert.equal(await ask([sign('in no tile', 9000, 9000, 141)]), 0)
  // A place whose list did not arrive is no place with nothing in it.
  for (const list of [undefined, []]) await assert.rejects(ask(list), /does not say what is placed/)
  writeFileSync(join(dir, path), 'another')
  await assert.rejects(ask([sign('at its wall', 404, 280, 141)]), /changed building source tile/)
  assert.equal(Object.keys(level.tiles).length, 1)
  // What stood on nothing already: let be while the city there is as it was, and refused where it changes.
  const stands = (...held) => ({ held, clear: [] })
  assert.equal(harmed(stands(false, false), stands(false, false)), null)
  assert.match(harmed(stands(false, false), stands(true, false)), /stands on nothing in the survey/)
  assert.equal(harmed(stands(true, false), stands(true, true)), null)
  assert.throws(() => ofCells('flying', [0, 1, 50, 60, 0, 1], 50), /nothing to stand on/)
})
