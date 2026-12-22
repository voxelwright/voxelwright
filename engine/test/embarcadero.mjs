// Probe the playable Embarcadero with the released shoreline, including the tile seam.
// node engine/test/embarcadero.mjs --dist <static SF build>
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { place } from '../runtime/utm.ts'

const { values } = parseArgs({ options: { dist: { type: 'string' } } })
const engine = dirname(import.meta.dirname)
const dist = resolve(engine, values.dist ?? 'dist-sf')
const read = file => JSON.parse(readFileSync(join(dist, file), 'utf8'))
const manifest = join('sf', read('sf/current.json').manifest)
const tiles = read(manifest).levels.find(level => level.level === 0).tiles
const core = (await WebAssembly.instantiate(readFileSync(join(engine, 'page/core.wasm')))).instance.exports
function load(file, take) {
  const b = readFileSync(join(dist, file))
  const p = core.bay_room(b.length)
  new Uint8Array(core.memory.buffer, p, b.length).set(b)
  assert.ok(take() >= 0, file)
}
core.bay_begin()
load('bay/tunnels.bin', core.world_tunnel_load)
load('bay/rules.bin', core.world_rules_load)
load('bay/bridges.bin', core.bay_bridges)
load('bay/kerbs.bin', core.bay_kerbs)
load('bay/marks-squares.bin', core.bay_marks)
load('bay/landmarks.bin', core.world_landmark_load)
for (const h of read('bay/heroes.json')) {
  if (h.only === 'night') continue
  const p = place(...h.at), t = place(...h.toward)
  core.bay_hero(h.sort, p.x, p.z, Math.round(h.foot * 10), Math.round(Math.atan2(t.z - p.z, t.x - p.x) * 1e6))
}
for (const key of ['211_264', '211_263', '212_263', '212_264']) load(join(dirname(manifest), tiles[key].path), core.bay_load)

// Survey baseline in metres, independent of the registry and the baker.
const a = 324.2 * Math.PI / 180, s = Math.sin(a), c = Math.cos(a)
const at = (u, w) => [Math.floor(528784 + 10 * (s * u + c * w)), Math.floor(660591 + 10 * (-c * u + s * w))]
const material = (u, y, w) => { const [x, z] = at(u, w); return core.world_kind(x, y, z) & 15 }
const asphalt = 6, concrete = 7, wood = 10, steel = 12
for (let u = 54; u <= 97; u++) {
  assert.equal(material(u, 12, 27.4), concrete, 'open or earthen quay at ' + u)
  assert.equal(material(u, 0, 30), 0, 'bay filled at ' + u)
  assert.equal(core.ground_at(...at(u, 41)), -30)
  assert.equal(material(u, 21, 5), asphalt, 'road lost at ' + u)
  for (let w = 20; w <= 27; w++) {
    assert.equal(core.feet_at(...at(u, w)), 28, 'uneven deck at ' + [u, w])
    assert.equal(core.surface4_at(...at(u, w)), 112)
    assert.equal(material(u, 27, w), concrete)
    if (u <= 78) assert.equal(material(u, 28, w), 0, 'obstruction at ' + [u, w])
  }
}
// Drive from the asphalt over the curb and across the inset walk. The
// benches and other fixtures must leave this crossing unobstructed.
for (let u = 58; u <= 86; u++) {
  let last = core.feet_at(...at(u, 10))
  for (let w = 10.25; w <= 20; w += 0.25) {
    const feet = core.feet_at(...at(u, w))
    assert.ok(Math.abs(feet - last) <= 1, 'step over 10 cm at ' + [u, w])
    if (w >= 12.5) assert.equal(material(u, feet - 1, w), concrete)
    assert.equal(material(u, feet, w), 0, 'obstructed crossing at ' + [u, w])
    last = feet
  }
}
for (const u of [31, 39, 47, 91, 99]) {
  for (let y = 26; y < 32; y++) assert.equal(material(u, y, 17.4), concrete, 'unsupported seat at ' + u)
  assert.equal(material(u, 32, 17.4), 0)
}
for (const u of [42.6, 103.0]) {
  for (let w = 55; w <= 250; w += 0.25) {
    for (let y = -20; y < 28; y += 2) {
      assert.ok([concrete, wood, steel].includes(material(u, y, w)), 'pier edge gap at ' + [u, y, w])
    }
  }
}
console.log('Embarcadero quay, open water, level apron, carriageway and both pier edges OK')
