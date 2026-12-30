// @ts-nocheck
// Read the same deployment as the camera. Keep coordinates absolute and use
// the core's own cooker, land cover, support queries and contact solver.
import { createHash, type BinaryLike } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { streamLandmarksInto } from '../page/bay/prepare.ts'
import { boundFiles, checkBuildings } from '../page/building-inputs.ts'
import { grid } from '../page/marks.ts'
import { installMarks } from '../page/wasm.ts'
import { place } from '../runtime/utm.ts'

export const digest = (bytes: NonSharedBuffer | BinaryLike) => createHash('sha256').update(bytes).digest('hex')
export const sites = JSON.parse(readFileSync(new URL('./sidewalk-sites.json', import.meta.url)))
export const cameras = sites.flatMap((site: { views: { [s: string]: unknown } | ArrayLike<unknown>; name: string }) => Object.entries(site.views).map(([suffix, v]) => ({
  name: site.name + '-' + suffix, at: v.slice(0, 3), lookDeg: v.slice(3, 5), fov: v[5], hour: v[6], rain: v[7],
})))

export function bundleDigest(dist: string) {
  const scripts = readdirSync(join(dist, 'assets')).filter(f => f.endsWith('.js')).sort().map(f => 'assets/' + f)
  return digest(JSON.stringify(['sf/index.html', ...scripts].map(f => [f, digest(readFileSync(join(dist, f)))])))
}

export function streetCore(dist: string | undefined, { worker = false } = {}) {
  const sf = join(dist, 'sf'), pointer = JSON.parse(readFileSync(join(sf, 'current.json')))
  const manifest = join(sf, pointer.manifest), bytes = readFileSync(manifest)
  if (digest(bytes) !== pointer.release) throw Error('Stale city manifest')
  const { levels, buildings } = JSON.parse(bytes)
  const bound = buildings === undefined && pointer.buildings === undefined ? null : checkBuildings(buildings, pointer)
  const level = levels.find((l: { level: number }) => l.level === 0)
  const files = readdirSync(join(dist, 'assets')).filter(name => /^core-[a-f0-9]{8}\.wasm$/.test(name))
  if (files.length !== 1) throw Error('Expected one built SF core')
  const wasm = readFileSync(join(dist, 'assets', files[0])), hash = digest(wasm)
  if (files[0] !== 'core-' + hash.slice(0, 8) + '.wasm') throw Error('Stale SF core')
  if (bound && hash !== bound.coreSha256) throw Error('Core differs from the building release')
  const api = new WebAssembly.Instance(new WebAssembly.Module(wasm), {}).exports
  api.bay_begin()
  const expected = bound && boundFiles(bound)
  const load = (file: string) => {
    const b = readFileSync(join(dist, 'bay', file))
    if (expected && digest(b) !== expected[file]) throw Error('Street input differs from the building release: ' + file)
    return b
  }
  const give = (call: string, buffer: NonSharedBuffer) => {
    const start = api.bay_room(buffer.length)
    new Uint8Array(api.memory.buffer, start, buffer.length).set(buffer)
    const result = api[call](0)
    if (result < 0) throw Error('Rejected ' + call)
    return result
  }
  const rules = load('rules-' + pointer.rulesSha256 + '.bin')
  if (digest(rules) !== pointer.rulesSha256) throw Error('Stale SF rules')
  give('world_rules_load', rules)
  give('world_tunnel_load', load('tunnels.bin'))
  const kerbs = load('kerbs.bin'), marks = load('marks.bin')
  give('bay_kerbs', kerbs)
  give('bay_bridges', load('bridges.bin'))
  streamLandmarksInto(api, Uint8Array.from(load('landmarks.bin')).buffer)
  const heroes = JSON.parse(load('heroes.json'))
  for (const h of heroes.heroes ?? heroes) {
    if (h.only === 'night') continue
    const at = place(...h.at), to = place(...h.toward)
    api.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(to.z - at.z, to.x - at.x) * 1e6))
  }
  if (!installMarks(api, worker ? load('marks-squares.bin') : marks, worker)) throw Error('Rejected street marks')
  const identity = { release: pointer.release, rules: pointer.rulesSha256, wasm: hash, kerbs: digest(kerbs), marks: digest(marks) }
  const held = new Map<string, number[]>()
  const times = { cook: [] as number[], load: [] as number[], tileBytes: [], walkBytes: [] as number[] }
  function area(x: number, z: number, radius = 700) {
    const { size, tiles } = level
    const needed = new Set<string>()
    for (let j = Math.floor((z - radius) / size); j <= Math.floor((z + radius) / size); j++) {
      for (let i = Math.floor((x - radius) / size); i <= Math.floor((x + radius) / size); i++) {
        const key = i + '_' + j
        if (tiles[key]) needed.add(key)
      }
    }
    if (!needed.size) throw Error('No fine tiles for street sample')
    for (const [key, origin] of held) if (!needed.has(key)) {
      api.bay_drop(...origin, level.gstep)
      held.delete(key)
    }
    for (const key of needed) if (!held.has(key)) {
      const tile = tiles[key], buffer = readFileSync(join(dirname(manifest), tile.path))
      if (digest(buffer) !== tile.sha256) throw Error('Stale tile ' + key)
      const before = performance.now()
      const n = give('bay_cook', buffer)
      times.cook.push(performance.now() - before)
      const dest = api.bay_room(n), source = api.bay_cooked()
      new Uint8Array(api.memory.buffer, dest, n).set(new Uint8Array(api.memory.buffer, source, n))
      times.tileBytes.push(n)
      times.walkBytes.push(new DataView(api.memory.buffer, dest, n).getUint32(124, true))
      const start = performance.now()
      if (api.bay_load() < 0) throw Error('Rejected cooked tile ' + key)
      times.load.push(performance.now() - start)
      held.set(key, key.split('_').map(i => Number(i) * size))
    }
  }
  const packet = (x: number, z: number) => {
    const ptr = api.bay_sidewalks(x, z)
    return new Float32Array(api.memory.buffer, ptr, api.bay_sidewalk_words()).slice()
  }
  let local: import('../page/marks.ts').RoadProfiles
  function windowAt(x: number, z: number) {
    if (!local) grid(Uint8Array.from(marks).buffer, select => { local = select })
    const b = local(x, z)
    const ptr = api.bay_marks_room(b.length)
    if (!ptr) throw Error('No room for street window')
    new Uint8Array(api.memory.buffer, ptr, b.length).set(b)
    if (api.bay_road_finish() < 0) throw Error('Rejected street window')
    return packet(x, z)
  }
  return { api, identity, times, area, packet, windowAt, marks }
}

// Each bin refers to this same list. Keep the origin out of the float
// arithmetic exactly as in the shader, including across the UTM grid.
export function streetRecords(packet) {
  if (!packet.length) return []
  const [x, z, n] = packet, start = 5 + n * n, end = packet[4]
  if (end < start || end > packet.length || (end - start) % 7) throw Error('Invalid sidewalk packet')
  const result = []
  for (let i = start; i < end; i += 7) {
    const [a, b, ...values] = packet.subarray(i, i + 7)
    result.push([x + a, z + b, ...values])
  }
  return result
}
