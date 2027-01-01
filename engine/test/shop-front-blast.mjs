// A painted shopfront after a blast (#2590): it is still that shop, with a hole where the blast reached and nothing
// changed beside it. One broken cell anywhere near used to take the whole front and leave the bare wall behind it.
//   node test/shop-front-blast.mjs
// The made street always runs; the shop beside the start on Clay runs on the city's own tiles and the real core where they are here.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flagWords, isBurst, isPiece, PIECE_BASE, PIECE_STEPS, pieceEdges } from '../page/joinery-damage.ts'
import { boxes as editBoxes } from '../page/edits.ts'
import { FRONT_DEPTH, FRONT_TOP, FRONT_TRADES, frontTrade, frontWidth, planFront } from '../page/shop-front.ts'
import { MAX_PANELS, RUN, RUN_FLOATS, shopJoinery } from '../page/shop-joinery.ts'
import { createShopLight } from '../page/shop-light.ts'
import { StreetFronts } from '../page/storefront-layout.ts'
import { storefrontSignShaderCode } from '../page/storefront-signs.ts'
import { brokenPane, fitStreetFrontage, startFrontShell } from '../page/walkin-interiors.ts'
import { writeCoreEdits } from '../page/wasm.ts'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')
/** The panels drawn over one point of a front, `u` cells along the wall from its middle and `v` up from its foot: [material, burst]. */
const drawnAt = (data, ox, oz, f, u, v) => {
  const found = []
  for (let i = 0; i < data.length; i += 20) {
    const du = (ox + data[i] - f.x) * f.nz - (oz + data[i + 2] - f.z) * f.nx, wide = Math.hypot(data[i + 4], data[i + 6]), high = data[i + 9]
    // (An end or a bracket is seen from the side.)
    if (Math.abs(data[i + 12] * f.nx + data[i + 14] * f.nz) < 0.2 || Math.abs((ox + data[i] - f.x) * f.nx + (oz + data[i + 2] - f.z) * f.nz) > 14) continue
    const s = (u - du) / wide / 2 + 0.5, t = (v - (data[i + 1] - f.ground)) / high / 2 + 0.5
    const [left, right, foot, top] = pieceEdges(data, i)
    if (s >= left && s <= right && t >= foot && t <= top) found.push([-data[i + 3], isBurst(data, i)])
  }
  return found
}
const whole = (found, material) => found.some(([m, burst]) => m === material && !burst)

// ── One front, 48 cells wide, facing the street at -z, over a wall one can break ──
{
  const f = { x: 5000, z: 5000, ground: 100, width: 48, nx: 0, nz: -1 }
  const make = (hits, thin) => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const inside = (b, x, y, z) => x >= b[0] && x < b[3] && y >= b[1] && y < b[4] && z >= b[2] && z < b[5]
    return {
      memory, ground_at: () => f.ground, top_at: () => 7,
      world_kind: (x, y, z) => z >= f.z && y < 200 && !(thin && hits.some((b) => inside(b, x, y, z))) ? 9 : 0,
      bay_street_face_count: () => 1,
      bay_street_faces_local(ox, oz) {
        new Float32Array(memory.buffer, 0, RUN_FLOATS).set([f.x - ox, f.ground, f.z - oz, f.width, f.nx, f.nz, 30, 1, hits.length ? 1 : 0, 0, 39, 1])
        return 0
      },
      world_trim_edited: (x, y, z, u, v, w) => +hits.some((b) => x < b[3] && u >= b[0] && y < b[4] && v >= b[1] && z < b[5] && w >= b[2]),
    }
  }
  const signs = () => [{ id: 'a', kind: 'fascia', title: 'Books', category: 'books', at: [f.x, 134, f.z - 4], normal: [0, 0, -1], hu: [12, 0, 0], hv: [0, 2, 0], style: {} }]
  const draw = (hits, thin = true) => { const p = shopJoinery(make(hits, thin), f.x, f.z - 60, signs(), [], undefined, false, new StreetFronts()); return { ...p, at: (u, v) => drawnAt(p.data, p.originX, p.originZ, f, u, v) } }
  const before = draw([])
  assert.ok(before.data.length && !isPiece(before.data, 0), 'an unbroken front is whole panels')
  // (To the right of someone looking at it is -x here: `u` runs that way.)
  const hole = [4990, 100, 4990, 5000, 118, 5010], after = draw([hole])
  assert.ok(whole(before.at(-5, 10), 1) || whole(before.at(5, 10), 1))
  const side = before.data.length && f.nz * (hole[0] + 5 - f.x) // the middle of the hole, along the wall
  assert.equal(after.at(side, 10).length, 0, 'where the wall is gone nothing hangs in the air')
  for (const [u, v] of [[-side, 10], [-side, 24], [side + 9 * Math.sign(side), 10], [side, 22]]) assert.ok(whole(after.at(u, v), 1), `the window ${u}, ${v} from the hole is as it was`)
  for (const m of [2, 3, 4, 6, 7, 22]) {
    const n = (d) => { let k = 0; for (let i = 0; i < d.length; i += 20) k += -d[i + 3] === m && !isPiece(d, i); return k }
    assert.equal(n(after.data), n(before.data), `panel ${m}, which nothing reached, is whole`)
  }
  // Only the pane is out, a cell of glass with the wall behind it: no hole down to the bare house, but a broken window.
  const paned = shopJoinery({ ...make([[4990, 100, 5000, 5000, 118, 5001]], true) }, f.x, f.z - 60, signs(), [], undefined, false, new StreetFronts())
  const pane = drawnAt(paned.data, paned.originX, paned.originZ, f, side, 10).filter(([m]) => m === 1)
  assert.ok(pane.length && pane.every(([, burst]) => burst), 'with its glass out the room is still drawn, burst')
  // The wall stands, and what hung on it is burst.
  const singed = draw([hole], false)
  assert.ok(singed.at(side, 10).some(([m, burst]) => m === 1 && burst) && !whole(singed.at(side, 10), 1), 'before a wall that stands the window is burst')
  // One that reached the cloth and the board: the cloth is torn, and the name's flag is that of the board's pieces.
  const high = draw([[4990, 124, 4984, 5000, 142, 5010]])
  assert.ok(!high.at(side, 31).some(([m]) => m === 6) && whole(high.at(-side, 31), 6), 'the awning is torn there and hangs beside it')
  assert.ok(!high.at(side, 34).some(([m]) => m === 2) && whole(high.at(-side, 34), 2), 'and so the board')
  const words = [...flagWords(high.data, high.fascias.get('a'))]
  assert.ok(words.length > 1 && words.every((w) => w % 20 === 19 && high.data[w - 16] === -2), 'every piece of the board has its flag')
  assert.equal(words.length, high.data.filter((v, i) => i % 20 === 3 && v === -2).length)
  // All of it: nothing is left, and no flag points at another shop's panel.
  const all = draw([[4900, 90, 4900, 5100, 200, 5020]])
  assert.ok(!all.data.length && !all.fascias.size, 'a front wholly gone leaves nothing')
  // The light on the pavement: one room, however many pieces of it stand.
  const light = createShopLight(); light.show({}, after)
  assert.equal(light.count, 1, 'its window lights the pavement once')
}
for (const lit of [false, true]) {
  const code = storefrontSignShaderCode(lit)
  assert.ok(code.includes(`const PIECE_BASE = ${PIECE_BASE}u;`) && code.includes(`const PIECE_STEPS = ${PIECE_STEPS}.0;`), 'the shader reads the pieces as they are written')
}
console.log('shop-front-blast: a hole in the made front leaves the rest of it')

// ── Real 3D carved voxel shopfronts for ALL 6 trades across 32..96 widths: blast pane & stock with zero upstairs collapse ──
const corePath = process.env.CORE ?? join(here, 'page/core.wasm')
if (existsSync(corePath)) {
  const coreMod = await WebAssembly.compile(readFileSync(corePath))
  const GLASS = 11, PLASTER = 9
  const countRegion = (c, f, W) => {
    const cells = new Map(), half = Math.ceil(W / 2) + 8
    for (let y = f.ground - 10; y < f.ground + 90; y++) {
      for (let x = f.x - half; x <= f.x + half; x++) {
        for (let z = f.z - 15; z <= f.z + FRONT_DEPTH + 10; z++) {
          const kind = c.world_kind(x, y, z)
          if (kind) cells.set(`${x},${y},${z}`, kind)
        }
      }
    }
    return cells
  }
  const diffRegion = (before, after, ground) => {
    let shop = 0, over = 0
    for (const [key] of before) if (!after.has(key)) {
      const y = Number(key.split(',')[1])
      if (y < ground + FRONT_TOP) shop++; else over++
    }
    return { shop, over }
  }
  const rayPick = (c, f, u, v) => {
    for (let out = 16; out > -FRONT_DEPTH; out -= 0.25) {
      const at = [Math.floor(f.x + f.nz * u + f.nx * out), f.ground + v, Math.floor(f.z - f.nx * u + f.nz * out)]
      const kind = c.world_kind(...at)
      if (kind) return { at, kind, out }
    }
    return null
  }
  const cases = [
    [0, 32], [0, 49.6], [1, 49.6], [1, 96], [2, 32], [2, 49.6],
    [3, 49.6], [3, 96], [4, 32], [4, 49.6], [5, 49.6], [5, 96],
  ]
  for (const [room, width] of cases) {
    const { exports: c } = await WebAssembly.instantiate(coreMod)
    const ground = 800
    const f = { x: 200, z: 200, ground, width, nx: 0, nz: -1, seed: 30 + room * 7, canopy: false, canvas: 98, room }
    assert.equal(frontTrade(f), FRONT_TRADES[room])
    const W = frontWidth(f)
    // Solid two-storey plaster house anchored to bedrock (z >= f.z) with an open flat sidewalk in front (z < f.z).
    const half = Math.ceil(W / 2) + 8
    const house = editBoxes(
      new Int32Array([
        f.x - half, f.x + half + 1, 450, ground + 1, f.z - 20, f.z + FRONT_DEPTH + 10, 7,
        f.x - half, f.x + half + 1, ground + 1, ground + 85, f.z, f.z + FRONT_DEPTH + 8, PLASTER,
      ]),
      [f.x - half, 450, f.z - 20, f.x + half + 1, ground + 85, f.z + FRONT_DEPTH + 10],
    )
    writeCoreEdits(c, house.words, -1, undefined, false)
    const land = {
      ground_at: () => f.ground,
      top_at: () => 7,
      feet_at: (_x, z) => z >= f.z ? f.ground + 86 : f.ground + 1,
      world_kind: c.world_kind,
    }
    const fit = fitStreetFrontage({ id: `front:${room}:${width}`, name: '', category: 'front', front: f, x: f.x / 10, z: f.z / 10, nx: f.nx, nz: f.nz }, land)
    assert.ok(fit && fit.front, `fitStreetFrontage built ${FRONT_TRADES[room]} w=${width}`)
    const shell = startFrontShell(fit, fit.front).step(Infinity)
    writeCoreEdits(c, shell.words, -1, undefined, true)
    const plan = planFront(f, Array(W).fill(0))
    const sheet = plan.panes.find(p => p[4] === 0 && p[5] === 1 && p[2] < 14)
    assert.ok(sheet, `front display pane exists for ${FRONT_TRADES[room]} w=${width}`)
    const u = plan.width / 2 - (sheet[0] + sheet[1]) / 2
    const stood = countRegion(c, f, W)
    const hitPane = rayPick(c, f, u, 13)
    assert.ok(hitPane && (hitPane.kind & 15) === GLASS, `${FRONT_TRADES[room]} w=${width}: first hit is display glass`)
    c.bodies_blast(...hitPane.at, 1, -1, 0)
    const rest = brokenPane(fit, sheet, land)
    assert.ok(rest, `${FRONT_TRADES[room]} w=${width}: brokenPane clears remaining glass sheet`)
    writeCoreEdits(c, rest.words, -1, undefined, false)
    const open = countRegion(c, f, W)
    const paneLoss = diffRegion(stood, open, f.ground)
    assert.equal(paneLoss.over, 0, `${FRONT_TRADES[room]} w=${width}: shattering pane dropped ${paneLoss.over} upstairs cells`)
    assert.ok(paneLoss.shop >= 100, `${FRONT_TRADES[room]} w=${width}: whole pane cleared (${paneLoss.shop} cells)`)
    const item = rayPick(c, f, u, 13)
    assert.ok(item && item.out < -1, `${FRONT_TRADES[room]} w=${width}: goods reachable behind shattered pane`)
    c.bodies_blast(...item.at, 1, -1, 0)
    const after = diffRegion(open, countRegion(c, f, W), f.ground)
    assert.equal(after.over, 0, `${FRONT_TRADES[room]} w=${width}: blasting stock dropped ${after.over} upstairs cells`)
    assert.ok(after.shop > 0 && after.shop < 100, `${FRONT_TRADES[room]} w=${width}: contained stock blast (${after.shop} cells)`)
  }
  console.log(`shop-front-blast: all 6 real voxel trades across 32..96 widths (${cases.length} cases) shattered cleanly with 0 upstairs collapse`)
}

// ── The shop beside the start on Clay, by the core's own blast ──
const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
if (!existsSync(join(root, 'current.json'))) console.log('shop-front-blast: no city tiles here')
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
  const EYE = [519971, 668909]
  const joinery = () => shopJoinery(c, ...EYE, [], [], undefined, false, new StreetFronts())
  const before = joinery(), fronts = []
  for (let i = 0; i < before.runs.length; i += RUN_FLOATS) {
    const r = before.runs
    if (!r[i + RUN.form]) fronts.push({ x: EYE[0] + r[i], z: EYE[1] + r[i + RUN.z], ground: r[i + RUN.ground], width: r[i + RUN.width], nx: r[i + RUN.nx], nz: r[i + RUN.nz] })
  }
  const f = fronts.filter((f) => f.nz < -0.9 && Math.hypot(f.x - 520030, f.z - 668940) < 60).sort((a, b) => Math.hypot(a.x - 520030, a.z - 668940) - Math.hypot(b.x - 520030, b.z - 668940))[0]
  assert.ok(f, 'a shop stands beside the start')
  const area = (p, f) => { let is = 0, burst = 0; for (let u = -f.width / 2 + 3; u < f.width / 2 - 3; u += 2) for (let v = 1; v < 30; v += 2) { const at = drawnAt(p.data, p.originX, p.originZ, f, u, v).filter(([m]) => m === 1); if (at.some(([, b]) => !b)) is++; else if (at.length) burst++ } return { is, burst } }
  const stood = area(before, f)
  assert.ok(stood.is > 100 && !stood.burst, 'its window is painted')
  // Off its left end, on the pavement: a third of the front is within reach.
  const at = [f.x + f.nz * (f.width / 2 - 4) + f.nx * 8, f.ground + 6, f.z - f.nx * (f.width / 2 - 4) + f.nz * 8].map(Math.round)
  c.bodies_blast(...at, 14, -1, 0)
  const after = joinery(), left = area(after, f)
  console.log(`shop-front-blast: of ${stood.is} spots of the window ${left.is} are as they were, ${left.burst} burst and ${stood.is - left.is - left.burst} gone; ${before.data.length / 20} panels, now ${after.data.length / 20}`)
  assert.ok(left.is > stood.is * 0.45 && left.is < stood.is * 0.95, 'the part of the window the blast did not reach is as it was')
  assert.ok(after.data.length / 20 < Math.min(MAX_PANELS, before.data.length / 20 + 700), 'and it costs no more than some hundred panels')
}
