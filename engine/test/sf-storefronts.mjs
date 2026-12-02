// Check every existing food and grocery doorway against the released SF tiles.
// npm --prefix engine run sf -- --only sf-storefronts --dist <built SF directory>
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hasStoreInterior, rawShopToMeta } from '../page/delivery.ts'
import { synthesizeInteriorBlueprint } from '../page/interiors.ts'
import { buildWalkInShellEdit, fitWalkInFootprint, walkInLocalToWorld } from '../page/walkin-interiors.ts'
import { numbers } from '../page/living.ts'
import { BODY, ON_FOOT } from '../page/person.ts'
import { read } from '../page/told.ts'
import { writeCoreEdits } from '../page/wasm.ts'
import { arg, here } from './kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const payload = json(join(dist, 'bay/places.json'))
const manifestPath = join(dist, 'sf', json(join(dist, 'sf/current.json')).manifest)
const level = json(manifestPath).levels.find(level => level.level === 0)
const module = new WebAssembly.Module(readFileSync(join(here, 'page/core.wasm')))
const stores = payload.shops.filter(s => hasStoreInterior(s.c)).map(s => rawShopToMeta(s, payload))
assert.ok(stores.length, 'SF storefront catalog is empty')
const tileOf = value => Math.floor(value * 10 / level.size)
const tiles = Map.groupBy(stores, s => tileOf(s.x) + '_' + tileOf(s.z))
const overlays = [
  ['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin'],
].map(([load, file]) => [load, readFileSync(join(dist, 'bay', file))])
// These two doors previously passed interior clearance but stopped a real player on the
// sidewalk: one had projecting trim, the other faced a wall across a narrow gap.
const approachRegressions = new Set(['ZENSHI Handcrafted Sushi', 'Beach Chalet Brewery & Restaurant'])
let walked = 0
const missing = []
function crossThreshold(core, fit, store) {
  const cx = Math.round((fit.doorX + 3 * fit.nx) * 10), cz = Math.round((fit.doorZ + 3 * fit.nz) * 10)
  core.living_figure(cx - 2, fit.floorYCells + 5, cz - 1, ...BODY)
  const id = core.living_last(), motor = numbers(ON_FOOT)
  const ptr = core.edits_room(motor.length)
  new Float32Array(core.memory.buffer, ptr, motor.length).set(motor)
  core.living_motor(id, motor.length)
  let pos
  const move = (speed, ticks) => {
    for (let i = 0; i < ticks; i++) {
      core.living_walk(id, Math.atan2(-fit.nz, -fit.nx), speed, 0, 0, 0)
      const words = core.bodies_advance(1 / 60)
      const update = read(new Uint32Array(core.memory.buffer, core.bodies_words(), words)).moves.find(m => m.id === id)
      if (update) pos = update.pos
    }
    assert.ok(pos, store.id)
    return -(pos[0] / 10 - fit.doorX) * fit.nx - (pos[2] / 10 - fit.doorZ) * fit.nz
  }
  assert.ok(move(0, 60) < 0 && move(0.33, 240) > 0.25, 'failed to walk in: ' + store.id)
  assert.ok(Math.abs(pos[1] - fit.floorYCells) < 22, 'body left the floor: ' + store.id)
  assert.ok(move(-0.33, 360) < 0, 'failed to walk out: ' + store.id)
  walked++
}
for (const [key, group] of tiles) {
  const core = new WebAssembly.Instance(module, {}).exports
  core.bay_begin()
  const loadBytes = (method, bytes) => {
    const ptr = core.bay_room(bytes.length)
    new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
    assert.ok(core[method]() >= 0, method)
  }
  for (const [load, bytes] of overlays) loadBytes(load, bytes)
  const [cx, cz] = key.split('_').map(Number)
  const neighbors = []
  for (let x = cx - 1; x <= cx + 1; x++) {
    for (let z = cz - 1; z <= cz + 1; z++) {
      const k = x + '_' + z, tile = level.tiles[k]
      if (tile) loadBytes('bay_load', readFileSync(join(dirname(manifestPath), tile.path)))
      if (tiles.has(k)) neighbors.push(...tiles.get(k))
    }
  }
  for (const store of group) {
    const fit = fitWalkInFootprint(store, core, neighbors)
    if (!fit) { missing.push(store.id); continue }
    const shell = buildWalkInShellEdit(synthesizeInteriorBlueprint(store), fit)
    writeCoreEdits(core, shell.words)
    for (const lateral of [-0.25, 0.25]) {
      for (let depth = -0.5 - (fit.recessM ?? 0); depth <= 1.6; depth += 0.25) {
        for (const height of [0.3, 0.95, 1.8]) {
          const point = walkInLocalToWorld(fit, fit.doorLocalX + lateral, height, depth).map(Math.round)
          assert.equal(core.world_solid(...point), 0, 'blocked doorway at ' + store.id + ' ' + point)
        }
      }
    }
    if (approachRegressions.has(store.name)) crossThreshold(core, fit, store)
    core.world_forget()
  }
}
assert.deepEqual(missing, [], 'storefronts without rooms')
assert.ok(walked >= approachRegressions.size, 'missing historic SF doorway fixtures')
console.log(walked + ' on-foot round trips')
console.log(stores.length + ' SF storefronts fitted and checked for walkable doorway clearance')
