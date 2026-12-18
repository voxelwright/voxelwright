// Height of the first free cell on the pavement, in the baker's city.
// The terrain, kerbs and their raised caps all come from the engine.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { installMarks } from '../../../page/wasm.ts'
import { place } from '../../../runtime/utm.ts'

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
const walk = process.argv[3] === '--walk'
if (walk) {
  core.bay_landmarks(1)
  for (const [name, call] of [['bridges.bin', 'bay_bridges'], ['tunnels.bin', 'world_tunnel_load']]) {
    const path = join(dist, 'bay', name)
    if (existsSync(path)) load(path, call)
  }
  const marks = join(dist, 'bay/marks-squares.bin')
  if (existsSync(marks) && !installMarks(core, readFileSync(marks), true)) throw Error('Cannot load ' + marks)
  load(join(dist, 'bay/landmarks.bin'), 'world_landmark_load')
  for (const h of JSON.parse(readFileSync(join(dist, 'bay/heroes.json')))) {
    if (h.only === 'night') continue
    const p = place(...h.at), q = place(...h.toward)
    const loaded = core.bay_hero(h.sort, Math.round(p.x), Math.round(p.z), Math.round(h.foot * 10),
      Math.round(Math.atan2(q.z - p.z, q.x - p.x) * 1e6))
    if (!loaded && h.sort >= 10000) throw Error('Missing reconstructed building ' + h.sort)
  }
}
const loaded = new Set()
const result = points.map(([x, z, count]) => {
  const key = Math.floor(x / level.size) + '_' + Math.floor(z / level.size)
  if (!loaded.has(key)) {
    load(process.argv[4] ? join(process.argv[4], key + '.bay') : join(dirname(manifest), level.tiles[key].path), 'bay_load')
    loaded.add(key)
  }
  const ptr = core.bay_street_probe(x, z)
  const [type, surface, grade, , , , , kind] = new Int32Array(core.memory.buffer, ptr, 8)
  if (type < 0) throw Error('No street at ' + [x, z])
  const free = grade + 1 + Number((surface & 7) === 1)
  if (walk) {
    const column = Array.from({ length: count + 1 }, (_, i) => core.world_kind(x, free - 1 + i, z))
    return [free, core.surface4_at(x, z), surface & 7, kind, ...column]
  }
  if (process.argv[3] === '--detail') return [surface & 7, free]
  const raised = (surface & 7) === 1 && core.world_kind(x, grade + 1, z) === kind
  return grade + 1 + Number(raised)
})
console.log(JSON.stringify(result))
