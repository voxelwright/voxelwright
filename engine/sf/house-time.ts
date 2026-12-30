// What the core takes to load a city's generated houses, and to make the sectors round a place (#2580). No page, no GPU.
//
//   node engine/sf/house-time.ts <built sf> <houses.hse | -> <x> <z>     (metres; - is the city as it is without them)
//
// The hash is of every word of every sector: a change that is only faster leaves it as it was.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openCore, give } from './houses.ts'
import type { ReleaseLevel, ReleasePointer } from './place-rules.ts'
import type { Point } from './road-surface.ts'
import type { CoreFile } from './shapes.ts'

const [dist, hse, mx, mz] = process.argv.slice(2) as unknown as [dist: string, hse: string, x: number, z: number] // the last two are text, which `* 10` below reads as numbers
const core = openCore(new URL('../page/core.wasm', import.meta.url)), x = mx * 10, z = mz * 10
// (JSON.parse reads the bytes as text by itself, here and below.)
const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')) as Buffer & string), manifest = join(dist, 'sf', pointer.manifest)
const { tiles }: ReleaseLevel = JSON.parse(readFileSync(manifest) as Buffer & string).levels.find((l: ReleaseLevel) => l.level === 0)
for (const [n, t] of [['kerbs.bin', core.bay_kerbs], ['bridges.bin', core.bay_bridges]] satisfies CoreFile[]) if (existsSync(join(dist, 'bay', n))) give(core, readFileSync(join(dist, 'bay', n)), t, n)
const rules = readFileSync(join(dist, 'bay/rules.bin'))
const time = <T>(what: string, f: () => T) => { const t = performance.now(), r = f(); console.log(`${what.padEnd(34)} ${(performance.now() - t).toFixed(1)} ms   memory ${(core.memory.buffer.byteLength / 1048576).toFixed(0)} MB`); return r }
time('rules' + (hse === '-' ? '' : ' and houses'), () => give(core, hse === '-' ? rules : Buffer.concat([rules, readFileSync(hse)]), core.world_rules_load, 'rules'))
for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) { const t = tiles[`${Math.floor(x / 2500) + i}_${Math.floor(z / 2500) + j}`]; if (t) give(core, readFileSync(join(manifest, '..', t.path)), core.bay_load, t.path) }
const hash = createHash('sha256')
const foot = core.feet_at(Math.round(x), Math.round(z))
time('first question', () => core.feet_at(Math.round(x) + 300, Math.round(z)))
for (const lod of [0, 1, 2, 3, 4]) for (const pass of [1, 2]) {
  const s = 64 << lod, r = lod < 2 ? 2 : 3; let n = 0; const t = performance.now(), worst: number[] = []
  for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) for (let k = 0; k < (lod < 2 ? 3 : 1); k++) { const q = performance.now(); const words = core.make_sector(Math.floor(x / s) + i, Math.floor(foot / s) + k, Math.floor(z / s) + j, lod); worst.push(performance.now() - q); n++; if (words > 0) hash.update(new Uint8Array(core.memory.buffer, core.tree_words(), words * 4)) }
  worst.sort((a, b) => b - a)
  console.log(`level ${lod} pass ${pass}: ${n} sectors, ${((performance.now() - t) / n).toFixed(2)} ms each, worst ${worst[0].toFixed(1)}`)
}
{
  // The flat walls the page draws beyond the finest cells (`bay_far_wall_field`), made again every 40 m.
  const at: Point = [Math.round(x), Math.round(z)], ms: number[] = []
  for (let i = 0; i < 5; i++) { const t = performance.now(); core.bay_far_wall_field(at[0] + i * 400, at[1]); ms.push(performance.now() - t) }
  const words = core.bay_far_wall_field_words(), field = new Float32Array(core.memory.buffer, core.bay_far_wall_field(...at), words)
  const bins = field[2] ** 2, fill = [...field.subarray(4, 4 + bins)].map((v) => v % 32)
  console.log(`flat walls: ${ms.map((v) => v.toFixed(1)).join(' ')} ms, ${words} words, ${(words - field[3]) / 9} planes, a bin has ${(fill.reduce((a, b) => a + b, 0) / bins).toFixed(1)}, at most ${Math.max(...fill)}, ${fill.filter((n) => n === 31).length} full`)
}
console.log('sectors', hash.digest('hex').slice(0, 16), ' memory', (core.memory.buffer.byteLength / 1048576).toFixed(0), 'MB')
