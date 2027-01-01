// A shopfront's two ends go back to the wall beside them and no further (#2504). They used to go back a full metre
// everywhere: beside a recessed door or an empty lot that was a blank slab six square metres large.
//   node test/shopfront-ends.mjs [--joinery <another shop-joinery.ts>]
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')
const other = process.argv.indexOf('--joinery')
const { shopJoinery, RUN_FLOATS } = await import(pathToFileURL(other < 0 ? join(here, 'page/shop-joinery.ts') : resolve(process.argv[other + 1])))
/** The most one plain end may show, square metres: a pilaster's side. */
const PLAIN_MOST = 2

/**
 * The end returns among a street's panels and what each shows to the street, square metres: the part with no solid cell
 * just outside it. A return is the full height of a front, one panel, and faces along the wall.
 */
function ends(land, eyeX, eyeZ) {
  const { data, originX, originZ } = shopJoinery(land, eyeX, eyeZ, [], []), found = []
  for (let i = 0; i < data.length; i += 20) {
    const p = data.subarray(i, i + 20)
    if (p[3] !== -5 || Math.abs(p[9] - 20.75) > 0.01) continue
    const x = originX + p[0], z = originZ + p[2], half = Math.hypot(p[4], p[6]), ax = p[4] / half, az = p[6] / half
    let open = 0
    const deep = Math.max(1, Math.round(half * 2)), step = half * 2 / deep
    for (let k = 0; k < deep; k++) for (let v = 0; v < 36; v++) {
      const d = -half + (k + 0.5) * step
      if (!(land.world_kind(Math.floor(x + ax * d + p[12] * 1.2), Math.floor(p[1] - 16.75 + v), Math.floor(z + az * d + p[14] * 1.2)) & 15)) open += step
    }
    found.push({ x, z, back: -half, front: half, ax, az, deep: half * 2, open: open / 100, framed: p[19] > 0 })
  }
  return found
}

// ── One front on a made street: how far out its own wall stands near its right end, and what stands beside that ──
const front = (beside, own = () => 0) => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  new Float32Array(memory.buffer, 0, RUN_FLOATS).set([0, 100, 0, 50, 0, 1, 30, 0, 0, 0, 35, 0])
  const world_kind = (x, y, z) => z < (Math.abs(x + 0.5) < 25 ? x > 20 ? own(x, y) : 0 : x > 0 ? beside(x, y) : 0) ? 9 : 0
  return ends({ memory, bay_street_faces_local: () => 0, bay_street_face_count: () => 1, world_kind }, 0, 0).find((e) => e.x > 0)
}
if (other < 0) {
  const flush = front(() => 0), recess = front(() => -9), lot = front(() => -99), proud = front(() => 6)
  assert.ok(flush.deep < 4.7 && recess.deep < 4.7, `an end stops at its own wall: ${flush.deep.toFixed(1)}, ${recess.deep.toFixed(1)} cells`)
  assert.ok(lot.open < PLAIN_MOST, `beside an empty lot it shows ${lot.open.toFixed(1)} m²`)
  assert.equal(proud.open, 0, 'a neighbour that stands further out covers it')
  const step = front(() => -5, () => -30)
  assert.ok(step.deep > 8 && step.deep < 9.7, `a front set back from its own plane goes back to its neighbour: ${step.deep.toFixed(1)} cells`)
  const gap = front(() => -99, () => -30)
  assert.ok(gap.deep > 14 && gap.framed, 'with no wall on either hand it keeps its depth, framed')
  const porch = front((x, y) => y < 130 ? -9 : 0, (x, y) => y < 120 ? -9 : 0)
  assert.ok(porch.deep > 11, 'it goes back as far as the deepest height needs')
}

// ── Clay from Powell to Grant and Grant from Bush to Broadway, off the city's own tiles where they are here ──
const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
if (!existsSync(join(root, 'current.json'))) console.log('shopfront-ends: made street passed; no city tiles here')
else {
  const { release } = JSON.parse(readFileSync(join(root, 'current.json')))
  const { exports: c } = await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(process.env.CORE ?? join(here, 'page/core.wasm'))))
  // Not openCity (#3229): painted fronts are on the tiles' own buildings; the page's city has generated houses on these streets, and no painted front.
  c.bay_begin()
  for (let x = 205; x <= 208; x++) for (let z = 262; z <= 267; z++) {
    const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${x}_${z}.bay`)), at = c.bay_room(tile.length)
    new Uint8Array(c.memory.buffer, at, tile.length).set(tile)
    assert.ok(c.bay_load())
  }
  const seen = new Map()
  let slowest = 0
  for (const [ax, az, bx, bz] of [[519846, 668923, 522693, 668452], [523330, 672410, 522066, 664620]]) {
    const long = Math.hypot(bx - ax, bz - az), ux = (bx - ax) / long, uz = (bz - az) / long
    for (let s = 0; s <= long; s += 250) {
      const from = performance.now(), found = ends(c, Math.round(ax + ux * s), Math.round(az + uz * s))
      slowest = Math.max(slowest, performance.now() - from)
      for (const e of found) {
        const along = (e.x - ax) * ux + (e.z - az) * uz, off = Math.abs((e.x - ax) * uz - (e.z - az) * ux)
        // By its front edge, which is where it is however deep it goes.
        if (along > -100 && along < long + 100 && off < 200) seen.set([e.x + e.ax * e.front, e.z + e.az * e.front, e.ax].map((v) => v.toFixed(1)).join(), e)
      }
    }
  }
  const all = [...seen.values()], plain = all.filter((e) => !e.framed && e.open > PLAIN_MOST), large = all.filter((e) => e.open > PLAIN_MOST)
  const worst = Math.max(...all.map((e) => e.open)), total = all.reduce((n, e) => n + e.open, 0)
  console.log(`shopfront-ends: ${all.length} ends on Clay and Grant show ${total.toFixed(0)} m², ${large.length} of them over ${PLAIN_MOST} m² (${plain.length} plain), the largest ${worst.toFixed(1)}; ${slowest.toFixed(0)} ms a street at most`)
  if (process.env.LIST) for (const e of large.sort((a, b) => b.open - a.open)) console.log((e.x / 10).toFixed(1), (e.z / 10).toFixed(1), e.deep.toFixed(1), e.open.toFixed(1))
  assert.ok(all.length > 100, 'the streets have shopfronts')
  if (other < 0) {
    assert.equal(plain.length, 0, 'no blank slab')
    assert.ok(large.length <= all.length * 0.05, `${large.length} of ${all.length} ends still go back over a pilaster's depth`)
  }
}
