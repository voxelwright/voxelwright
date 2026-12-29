// What was placed in the city by hand stands on the generated buildings of a release (sf/placed-things.mjs, #2580, #2844).
// On a made-up city of one building; the city's own records are asked in games/voxels-world/test/sf-placed-things.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkPlacedInRelease, fallen, loadPlacedThings, ofCells, settling } from '../sf/placed-things.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'
import { encodeHouses, give, openCore } from '../sf/houses.mjs'
import { landmarksBin } from '../sf/landmarks.mjs'
import { tunnelsBin } from '../sf/tunnels.mjs'

const wasm = join(import.meta.dirname, '../page/core.wasm'), offline = readFileSync(wasm)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const landmarks = landmarksBin(), tunnels = tunnelsBin()
const GROUND = 140, FLAT = Array(9).fill(0)
/** The building over the survey's outline, from [200, 200] to [400, 400]. */
const rules = Buffer.concat([placeRulesBin(), encodeHouses([{
  id: 'one', replaces: [200, 200, 400, 400], corner: [200, 200], toward: [400, 200], depth: 200, style: 'BrickCommercial', floors: 2,
  streets: ['front'], trade: 'cafe', seed: 7, scheme: 0, foot: GROUND + 1, ground: { front: FLAT, left: FLAT, right: FLAT, back: FLAT },
}], wasm)])

/** One flat tile with that outline, on disk. */
function city(t) {
  const out = [], i32 = (...v) => out.push(Buffer.from(new Int32Array(v).buffer)), i16 = (v, n) => out.push(Buffer.from(new Int16Array(n).fill(v).buffer))
  i32(0x31594142, 0, 0, 2500, 50, 51, 0, 0, 20, 126, 0, 0, 1, 4, 0, 0)
  i16(GROUND, 51 * 51)
  // The surveyed surface: the building's flat top at 300, the ground elsewhere.
  const top = new Int16Array(126 * 126).fill(GROUND)
  for (let j = 10; j <= 20; j++) for (let i = 10; i <= 20; i++) top[j * 126 + i] = 300
  out.push(Buffer.from(top.buffer), Buffer.alloc(2 * 126 * 126))
  i32(0, 4, 776, 776, 30 | (26 << 8) | (1 << 16), GROUND); i32(200, 200, 3, 400, 200, 1, 400, 400, 1, 200, 400, 5)
  const tile = Buffer.concat(out), dir = mkdtempSync(join(tmpdir(), 'placed-')), path = 'tiles/0/0_0.bay'
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'tiles/0'), { recursive: true }); writeFileSync(join(dir, path), tile)
  const level = { size: 2500, tiles: { '0_0': { path, bytes: tile.length, sha256: sha(tile) } } }
  const core = openCore(offline)
  give(core, rules, core.world_rules_load, 'rules'); give(core, tile, core.bay_load, 'tile')
  return { dir, path, roof: core.roof_at(300, 300), ask: things => checkPlacedInRelease(dir, level, rules, offline, { heroes: [], landmarks, tunnels }, things) }
}
/** A sign of cells: a post at (x, z) from 2 under `foot`, and a panel 4 cells wide over it. */
const sign = (id, x, z, foot) => ofCells(id, [x, x + 4, foot - 2, foot + 20, z, z + 4, x, x + 4, foot + 20, foot + 40, z, z + 4], foot + 20)
/** A thing that looks for its roof within `most` cells of `y`, as the page settles one. */
const thing = (id, y, most = 30) => settling(id, [300, y, 300], [8, 10, 8], core => { const g = core.roof_at(300, 300); return Math.abs(g - y) < most ? g : y })

test('a thing off the roof is refused, and one that stands on it is not', async t => {
  const { roof, ask } = city(t)
  assert.ok(roof > GROUND + 60 && Math.abs(roof - 300) > 30, `the building stands ${roof} high, not as the survey had it`)
  // Put at the survey's height it hangs in the air, or is inside the building. Every fault is told at once.
  await assert.rejects(ask([thing('the old height', 300), thing('the new height', roof), sign('at its wall', 404, 280, GROUND + 1), sign('old sign', 300, 300, 300)]), (e) => {
    assert.match(e.message, /the old height (stands on nothing|is inside a building)/); assert.match(e.message, /old sign (stands on nothing|is inside a building)/)
    assert.doesNotMatch(e.message, /the new height|at its wall/); return true
  })
  assert.deepEqual(await ask([thing('the new height', roof), sign('new sign', 300, 300, roof), sign('at its wall', 404, 280, GROUND + 1)]), { asked: 3, skipped: [] })
})

test('an unreadable sidewalk survey certifies nothing', async t => {
  const { dir, path } = city(t), tile = readFileSync(join(dir, path))
  const level = { size: 2500, tiles: { '0_0': { path, bytes: tile.length, sha256: sha(tile) } } }
  await assert.rejects(checkPlacedInRelease(dir, level, rules, offline, { heroes: [], landmarks, tunnels, kerbs: Buffer.from('KERB') }, [sign('at its wall', 404, 280, GROUND + 1)]), /refused sidewalk survey/)
})

test('a build asked for the buildings of old stops before it clears its output', t => {
  const out = mkdtempSync(join(tmpdir(), 'old-build-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  writeFileSync(join(out, 'kept'), '')
  const { SF_BUILDINGS: _, ...env } = process.env
  for (const [args, more] of [[['--buildings', 'selection.json'], {}], [[], { SF_BUILDINGS: '/none.json' }]]) {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../sf/build.mjs'), '--out', out, ...args], { env: { ...env, ...more }, encoding: 'utf8', timeout: 20_000 })
    assert.equal(r.status, 1); assert.match(r.stderr, /are gone/); assert.ok(existsSync(join(out, 'kept')))
  }
})

test('a sign whose panel is in the building is refused, though its post stands', async t => {
  const { ask } = city(t)
  // It stands on the pavement and reaches in over the wall.
  await assert.rejects(ask([ofCells('in the wall', [184, 188, GROUND - 1, GROUND + 40, 280, 284, 196, 206, GROUND + 40, GROUND + 60, 280, 300], GROUND + 40)]), /in the wall is inside a building \(\d+ of \d+ cells\)/)
})

test('a thing takes its room with it to the roof it finds', () => {
  // Ground whose feet are at `y`, but for one column in the thing's room.
  const ground = (y, column) => { const at = (i, j) => i === 3 && j === 0 ? column : y; return { roof_at: at, world_solid: (i, h, j) => Number(h < at(i, j)) } }
  const it = settling('it', [0, 100, 0], [8, 20, 8], core => core.roof_at(0, 0)), buried = core => it.look(core).clear.filter(free => !free).length
  assert.deepEqual([[100, 98], [100, 140], [100, 119], [80, 78], [80, 90]].map(([y, column]) => buried(ground(y, column))), [0, 20, 19, 0, 10])
  assert.equal(fallen(it.look(ground(80, 78))), null)
  // The ground slopes, and a cornice may touch a sign.
  assert.equal(fallen({ held: [false, true, false], clear: [true, true, true, false] }), null)
  assert.match(fallen({ held: [true], clear: [true, false] }), /is inside a building \(1 of 2 cells\)/)
  assert.match(fallen({ held: [false], clear: [true] }), /stands on nothing/)
})

test('nothing to ask, or nothing to be sure of', async t => {
  const { ask, dir, path } = city(t)
  // The second is within reach of a tile, but not over one.
  assert.deepEqual(await ask([sign('in no tile', 9000, 9000, 141), sign('past the edge', 2510, 280, 141), sign('at its wall', 404, 280, 141)]), { asked: 1, skipped: ['in no tile', 'past the edge'] })
  // A place whose list did not arrive is no place with nothing in it.
  for (const list of [undefined, []]) await assert.rejects(ask(list), /does not say what is placed/)
  writeFileSync(join(dir, path), 'another')
  await assert.rejects(ask([sign('at its wall', 404, 280, 141)]), /changed city tile/)
  assert.throws(() => ofCells('flying', [0, 1, 50, 60, 0, 1], 50), /nothing to stand on/)
})

test('a module that gives no whole list is refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'placed-module-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = (name, code) => { writeFileSync(join(dir, name), code); return join(dir, name) }
  const good = "{ id: 'a', box: [0, 0, 1, 1], look: () => ({ held: [true], clear: [] }) }"
  for (const [name, code, why] of [
    ['broken.mjs', 'export const', /cannot be loaded/], ['throws.mjs', "throw Error('no records')", /cannot be loaded: no records/],
    ['other.mjs', 'export const placed = []', /exports no placedThings\(\)/], ['fails.mjs', "export function placedThings() { throw Error('no boards') }", /gives no list: no boards/],
    ['empty.mjs', 'export const placedThings = () => []', /lists nothing/], ['nothing.mjs', 'export async function placedThings() {}', /lists nothing/],
    ['half.mjs', `export const placedThings = () => [${good}, { id: 'b', box: [0, 0, NaN, 1], look() {} }]`, /no \{ id, box, look \} at 1/],
  ]) await assert.rejects(loadPlacedThings(file(name, code)), why, name)
  for (const none of [join(dir, 'gone.mjs'), dir]) await assert.rejects(loadPlacedThings(none), /is not a file/)
  assert.equal((await loadPlacedThings(file('good.mjs', `export const placedThings = async () => [${good}]`))).length, 1)
})
