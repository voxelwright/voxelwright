// CPU benchmark. Run the same loaded worker through the same SF sites in
// order. Warm the module and recycled packs once, then count complete passes.
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { sites, streetCore } from './street-core.ts'
import { stats } from './sidewalk-audit.ts'
import type { Vec3 } from './shapes.ts'

const { values } = parseArgs({ options: { dist: { type: 'string' }, reference: { type: 'string' }, out: { type: 'string' } } })
if (!values.dist || !values.out) throw Error('Supply --dist and --out')
// A one-cell change to a footing can move it to the next sector.
// Freeze the exact L0 work list from a single reference deployment.
function workload(dist: string) {
  const { api, area, identity } = streetCore(dist)
  const groups = sites.map(({ bank: [x, z, u, v] }) => {
    area(x, z, 620)
    const sectors = new Map<string, Vec3>()
    for (let d = -7; d <= 30; d += 12) for (let s = -290; s <= 300; s += 30) {
      const a = Math.floor(x + u * s - v * d), b = Math.floor(z + v * s + u * d)
      const g = api.ground_at(a, b)
      const xyz = [a, g + 1, b].map(q => Math.floor(q / 64)) as Vec3
      if (g > -50) sectors.set(xyz.join('/'), xyz)
    }
    return { x, z, u, v, sectors: [...sectors.values()] }
  })
  return { groups, identity }
}
const reference = workload(values.reference ?? values.dist)
const { api, area, times, identity } = streetCore(values.dist)
if (reference.identity.release !== identity.release) throw Error('Use the same source release for both runs')
const samples = { ...times, sector: [] as number[], field: [] as number[], pavement: [] as number[], contact: [] as number[], sectorBytes: [] as number[], surveyBytes: [] as number[], fieldBytes: [] as number[] }
function run() {
  for (const { x, z, u, v, sectors } of reference.groups) {
    area(x, z, 620)
    let start = performance.now(), words = 0
    for (const q of sectors) words += api.make_sector(...q, 0)
    samples.sector.push((performance.now() - start) / sectors.length)
    samples.sectorBytes.push(words * 4 / sectors.length)
    start = performance.now()
    words = 0
    for (let i = -5; i < 5; i++) {
      api.bay_road_field(x + u * i * 10, z + v * i * 10)
      words += api.bay_road_field_words()
    }
    samples.field.push((performance.now() - start) / 10)
    samples.fieldBytes.push(words * 4 / 10)
    words = 0
    start = performance.now()
    for (let i = -5; i < 5; i++) {
      api.bay_sidewalks(x + u * i * 10, z + v * i * 10)
      words += api.bay_sidewalk_words()
    }
    samples.pavement.push((performance.now() - start) / 10)
    samples.surveyBytes.push(words * 4 / 10)
    const probes: [x: number, z: number, foot: number][] = []
    for (let i = -220; i < 220; i++) {
      const a = x + u * i - v * 11, b = z + v * i + u * 11
      probes.push([a, b, api.feet_at(Math.floor(a), Math.floor(b))])
    }
    start = performance.now()
    for (let j = 0; j < 5; j++) for (const [a, b, c] of probes) api.world_road_top(a, b, c)
    samples.contact.push((performance.now() - start) / probes.length / 5)
  }
}
run()
for (const series of Object.values(samples)) series.length = 0
for (let i = 0; i < 4; i++) run()
const distributions = Object.fromEntries(Object.entries(samples).map(([key, a]) => [key, stats(a)]))
const wasmBytes = api.memory.buffer.byteLength
console.table(distributions)
console.log('Elapsed milliseconds per Wasm call, bytes per sector or index, Wasm high water', wasmBytes)
writeFileSync(values.out, JSON.stringify({ identity, reference, distributions, samples, wasmBytes }) + '\n')
