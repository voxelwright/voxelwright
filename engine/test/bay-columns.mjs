// What a Bay column costs in the built core (#1924): single cells asked round the Action Slice's captured streets, as
// a body's points ask them, with nothing kept (a new Bay generation), then again. Reads the city build's tiles.
//   node test/bay-columns.mjs [path/to/core.wasm]      (after npm run core -- --release)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'

const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
const { release } = JSON.parse(readFileSync(join(root, 'current.json')))
const wasm = await WebAssembly.compile(readFileSync(process.argv[2] ?? join(here, 'page/core.wasm')))
const { exports: c } = await WebAssembly.instantiate(wasm)
const spots = [[499217, 678875], [501526, 678430], [500702, 678497]]
c.bay_begin()
const held = new Set()
for (const [x, z] of spots) {
  for (let tx = Math.floor((x - 1196) / 2500); tx <= Math.floor((x + 1196) / 2500); tx++) {
    for (let tz = Math.floor((z - 1196) / 2500); tz <= Math.floor((z + 1196) / 2500); tz++) {
      if (held.has(`${tx}_${tz}`)) continue
      held.add(`${tx}_${tz}`)
      const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${tx}_${tz}.bay`))
      const ptr = c.bay_room(tile.length)
      new Uint8Array(c.memory.buffer, ptr, tile.length).set(tile)
      assert.ok(c.bay_load() > 0)
    }
  }
}
const split = (v) => [Number(BigInt.asUintN(32, v)), Number(v >> 32n)]
const rows = []
for (const [label, half, step, ystep] of [['street 12 m, every 3rd', 60, 3, 2], ['street 40 m, every 2nd', 200, 2, 3]]) {
  for (const [x0, z0] of spots) {
    const g = c.ground_at(x0, z0)
    // Warm the compiler on another generation, then time a cold one and a warm one.
    c.bay_probe_solid(x0, z0, half, step, g, g + 24, ystep, 1)
    let t = performance.now()
    const [built, solid] = split(c.bay_probe_solid(x0, z0, half, step, g, g + 24, ystep, 1))
    const cold = performance.now() - t
    t = performance.now()
    const [again, solid2] = split(c.bay_probe_solid(x0, z0, half, step, g, g + 24, ystep, 0))
    const warm = performance.now() - t
    assert.equal(solid, solid2)
    rows.push({ label, at: `${x0},${z0}`, g, solid, columns: built, coldMs: +cold.toFixed(2), usPerColumn: +(cold * 1e3 / Math.max(1, built)).toFixed(2), againColumns: again, warmMs: +warm.toFixed(2) })
  }
}
console.table(rows)
// A car's points pressed into a building ask about 1,300 to 1,900 columns at once (#1924): at 2 µs each that is under
// 4 ms, an eighth of a 30 Hz step. Measured 0.4 to 0.9 µs here on a desktop (release core, wasm-opt 134).
const worst = Math.max(...rows.map((r) => r.usPerColumn))
assert.ok(worst <= 2, `a Bay column took ${worst} µs in the built core`)
console.log(`bay-columns: a Bay column takes at most ${worst} µs in the built core`)
