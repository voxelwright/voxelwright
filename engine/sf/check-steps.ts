// A paper street's steps rise straight across it, not in a stagger of short treads (#425).
//
//   node sf/check-steps.ts [--dist dist-sf] [--box x0,z0,x1,z1] [--limit 0.02]
//
// It reads a built San Francisco folder through this checkout's core, as check-carriageway.ts does, and walks the
// steps on pavement in the box (cells; Greenwich Street from Leavenworth to Hyde by default, where the owner saw a
// grey ribbon of staggered treads climbing the bank beside the flight). Each pair of step samples half a metre apart
// across the street (along z: the street runs within 10 degrees of x) should stand on one tread: a straight riser
// crosses the street square. The check fails when more than `limit` of those pairs differ by a riser (20 cm or more).
// Release b029a3e5 has 279 of 1416 such pairs (19.7%); release 2c29463d has 2 of 1223. Exit 1 on failure.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CoreExports } from '../page/core-abi.d.ts'
import type { ReleaseManifest, ReleasePointer } from './place-rules.ts'
import type { ClassGrid, CoreFile } from './shapes.ts'

const here = new URL('..', import.meta.url).pathname
const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const dist = resolve(here, arg('dist', 'dist-sf'))
const [x0, z0, x1, z1] = (arg('box', '511780,660740,512530,660900')).split(',').map(Number)
const LIMIT = Number(arg('limit', '0.02'))
const STEPS = 64, PAVEMENT = 1, RISER = 2 * 4 // one riser, 20 cm (surface4_at is in quarter cells)

const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const manifest: ReleaseManifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)!
const size = level0.size

const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page', 'core.wasm'))))).exports as unknown as CoreExports /* what core.wasm exports, from the generated core-abi.d.ts */
if (!api.surface4_at) throw Error('page/core.wasm has no surface4_at: npm run core')
const give = (bytes: Uint8Array, call: () => number, what: string) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what} this core does not read`)
}
api.bay_begin()
const bay = join(dist, 'bay')
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]] satisfies CoreFile[])
  if (existsSync(join(bay, file))) give(readFileSync(join(bay, file)), call, file)
const tiles = new Map<string, ClassGrid>()
for (let i = Math.floor(x0 / size); i * size < x1; i++)
  for (let j = Math.floor(z0 / size); j * size < z1; j++) {
    const key = `${i}_${j}`
    if (!level0.tiles[key]) continue
    const bytes = readFileSync(join(release, level0.tiles[key].path))
    const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
    give(bytes, api.bay_load, key)
    const [gw, tw] = [h[5], h[9]]
    tiles.set(key, { tw, tx0: h[10], tz0: h[11], tstep: h[8], cls: new Uint8Array(bytes.buffer, bytes.byteOffset + 64 + gw * gw * 2 + tw * tw * 2, tw * tw) })
  }
if (!tiles.size) throw Error(`no level-0 tile in the box ${[x0, z0, x1, z1]}`)
const cls = (x: number, z: number) => {
  const t = tiles.get(`${Math.floor(x / size)}_${Math.floor(z / size)}`)
  return t ? t.cls[Math.floor((z - t.tz0) / t.tstep) * t.tw + Math.floor((x - t.tx0) / t.tstep)] : 0
}
const step = (x: number, z: number) => { const c = cls(x, z); return (c & 7) === PAVEMENT && (c & STEPS) !== 0 }

let pairs = 0, staggered = 0
const where = new Map<string, number>()
for (let z = z0 + 2; z + 5 < z1; z += 5)
  for (let x = x0 + 2; x < x1; x += 5) {
    if (!step(x, z) || !step(x, z + 5)) continue
    pairs++
    if (Math.abs(api.surface4_at(x, z) - api.surface4_at(x, z + 5)) < RISER) continue
    staggered++
    const k = `${Math.floor(x / 100) * 10} m`
    where.set(k, (where.get(k) ?? 0) + 1)
  }
const share = pairs ? staggered / pairs : 0
console.log(`${pairs} pairs of step samples half a metre apart across the street, ${staggered} a riser apart (${(share * 100).toFixed(1)}%)`)
if (staggered) console.log(`  by x (10 m bins): ${[...where].sort().map(([k, n]) => `${k}:${n}`).join(' ')}`)
const failed = !pairs || share > LIMIT
console.log(`${failed ? 'FAIL' : 'pass'}: release ${pointer.release.slice(0, 12)}, ${!pairs ? 'no steps in the box' : `${(share * 100).toFixed(1)}% staggered (limit ${(LIMIT * 100).toFixed(0)}%)`}`)
process.exit(failed ? 1 : 0)
