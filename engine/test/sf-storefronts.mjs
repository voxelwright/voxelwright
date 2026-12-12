// Check every existing food and grocery doorway against the released SF tiles.
// npm --prefix engine run sf -- --only sf-storefronts --dist <built SF directory>
// npm --prefix engine run sf -- --only sf-storefronts --style-c --dist <built SF directory>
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
import { boxes } from '../page/edits.ts'
import { arg, here } from './kit.mjs'

const styleC = process.argv.includes('--style-c')
const dist = resolve(here, arg('dist', 'dist-sf'))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const payload = json(join(dist, 'bay/places.json'))
const manifestPath = join(dist, 'sf', json(join(dist, 'sf/current.json')).manifest)
const level = json(manifestPath).levels.find(level => level.level === 0)
const module = new WebAssembly.Module(readFileSync(resolve(here, arg('wasm', 'page/core.wasm'))))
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
function loadNeighborhood(key, style = false) {
  const core = new WebAssembly.Instance(module, {}).exports
  core.bay_begin()
  if (style) core.bay_style(1)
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
  return { core, neighbors }
}

function checkFrontage(core, bp, fit, name) {
  const axis = fit.nx === 0 || fit.nz === 0
  const W = Math.round(fit.widthM * 10)
  const door = Math.max(12, Math.min(W - 13, Math.round(fit.doorLocalX * 10)))
  const doorH = Math.min(Math.round(fit.heightM * 10) - 5, 23)
  const recess = Math.round((fit.recessM ?? 0) * 10)
  const [x0, , z0, x1, , z1] = fit.box
  // The rotated site already has a facade. Seed one backing layer for the synthetic square site.
  const y = fit.floorYCells
  if (axis) writeCoreEdits(core, boxes(new Int32Array([x0, x1, y + 12, y + 13, z0, z1, bp.theme.trimKind]), [x0, y + 12, z0, x1, y + 13, z1]).words)
  writeCoreEdits(core, buildWalkInShellEdit(bp, fit).words)
  let glass = 0, frameIntrusions = 0, uncut = 0, leaf = 0, sill = 0, doorBlocks = 0
  for (let z = z0; z < z1; z++) {
    for (let x = x0; x < x1; x++) {
      const dx = axis ? x - Math.round(fit.doorX * 10) : x + 0.5 - fit.doorX * 10
      const dz = axis ? z - Math.round(fit.doorZ * 10) : z + 0.5 - fit.doorZ * 10
      const across = dx * -fit.nz + dz * fit.nx
      const depth = dx * -fit.nx + dz * -fit.nz
      const lx = axis ? door + across : Math.floor(fit.doorLocalX * 10 + across)
      const lz = Math.floor(depth)
      const inWindow = [[4, door - 11], [door + 12, W - 4]].some(([lo, hi]) => hi - lo >= 4 && lx >= lo && lx < hi)
      if (inWindow && lz >= -12 - recess && lz <= 0) {
        for (const ly of [9, 12, 16, doorH]) {
          const cell = core.world_kind(x, y + ly, z)
          if (lz === 0 && (cell & 15) === 11) glass++
          else if (lz === 0) frameIntrusions++
          else if (cell !== 0) uncut++
        }
      }
      if (lx === door + 10 && lz >= 2 && lz < 9 && (core.world_kind(x, y + 15, z) & 15) === 11) leaf++
      if (Math.abs(lx - door) <= 4 && lz >= -2 - recess && lz <= 1) {
        if (core.world_kind(x, y, z) === bp.theme.trimKind) sill++
        for (const ly of [3, 12, 18]) if (core.world_solid(x, y + ly, z)) doorBlocks++
      }
    }
  }
  assert.ok(glass > 30, name + ': both sides have substantial display glazing')
  assert.equal(frameIntrusions + uncut, 0, name + ': no sash or backing in front of or within the display glazing')
  assert.ok(leaf >= 4, name + ': glazed door leaf is mounted along the jamb')
  assert.ok(sill >= 24, name + ': threshold extends through the entrance')
  assert.equal(doorBlocks, 0, name + ': door and threshold leave the central approach walkable')
}

// Exercise the actual reported rotated shop and an axis-aligned, recessed storefront.
const grocer = stores.find(s => Math.hypot(s.x - 52548.1, s.z - 66294.1) < 0.15 && s.category === 'supermarket')
assert.ok(grocer, 'Neighborhood Grocer is present')
const key = tileOf(grocer.x) + '_' + tileOf(grocer.z)
const { core: grocerCore, neighbors: grocerNeighbors } = loadNeighborhood(key, styleC)
const fit = fitWalkInFootprint(grocer, grocerCore, grocerNeighbors)
assert.ok(fit && fit.nx !== 0 && fit.nz !== 0, 'Neighborhood Grocer uses the angled writer')
const bp = synthesizeInteriorBlueprint(grocer)
checkFrontage(grocerCore, bp, fit, 'Neighborhood Grocer')
const square = new WebAssembly.Instance(module, {}).exports
checkFrontage(square, bp, {
  doorX: 120, doorZ: 100, nx: 0, nz: 1, floorYCells: 450,
  widthM: 8, depthM: 4, heightM: 3.2, doorLocalX: 4, recessM: 1.2,
  box: [1159, 446, 958, 1242, 483, 1026],
}, 'axis-aligned recessed storefront')
console.log('2 storefront frontages: single glazing, open glazed door leaf, flush sill and clear approach')

for (const style of [false, true]) {
  const { core } = loadNeighborhood('210_265', style)
  for (const x of [525_600, 525_605, 525_610]) {
    for (const y of [240, 250, 270, 290]) {
      const cell = core.world_kind(x, y, 662_955)
      assert.equal(cell & 15, 9, 'Vallejo upper setback is still plaster')
      assert.equal(cell >> 8, 5, 'Vallejo upper setback no longer inherits the green podium wall')
    }
  }
  const podium = core.world_kind(525_605, 212, 662_940)
  assert.ok((podium >> 8) >= 106 && (podium >> 8) <= 115, 'the lower wing retains its siding')
  assert.equal(core.world_solid(525_605, 250, 662_940), 0, 'the low roof stays below the upper setback')
}
console.log('2 Vallejo palette modes: neutral upper setback and intact low podium')

if (process.argv.includes('--fixtures-only')) process.exit(0)

for (const [key, group] of tiles) {
  const { core, neighbors } = loadNeighborhood(key, styleC)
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
console.log(stores.length + (styleC ? ' Style C' : '') + ' SF storefronts fitted and checked for walkable doorway clearance')
