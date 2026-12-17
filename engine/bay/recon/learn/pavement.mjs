// Height of the first free cell on the pavement, in the baker's city.
// The terrain, kerbs and their raised caps all come from the engine.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const dist = process.argv[2], points = JSON.parse(readFileSync(0, 'utf8'))
const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')))
const manifest = join(dist, 'sf', pointer.manifest)
const level = JSON.parse(readFileSync(manifest)).levels[0]
const { instance: { exports: core } } = await WebAssembly.instantiate(readFileSync(new URL('../../../page/core.wasm', import.meta.url)))
function load(file, method) {
  const bytes = readFileSync(file)
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  if (core[method]() < 0) throw Error('Cannot load ' + file)
}
core.bay_begin()
core.bay_style(1)
load(join(dist, 'bay', 'rules-' + pointer.rulesSha256 + '.bin'), 'world_rules_load')
load(join(dist, 'bay/kerbs.bin'), 'bay_kerbs')
const loaded = new Set()
const result = points.map(([x, z]) => {
  const key = Math.floor(x / level.size) + '_' + Math.floor(z / level.size)
  if (!loaded.has(key)) {
    load(join(dirname(manifest), level.tiles[key].path), 'bay_load')
    loaded.add(key)
  }
  const ptr = core.bay_street_probe(x, z)
  const [type, surface, grade, , , , , kind] = new Int32Array(core.memory.buffer, ptr, 8)
  if (type < 0) throw Error('No street at ' + [x, z])
  const raised = surface === 1 && core.world_kind(x, grade + 1, z) === kind
  return grade + 1 + Number(raised)
})
console.log(JSON.stringify(result))
