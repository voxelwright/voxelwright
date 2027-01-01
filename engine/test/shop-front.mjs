// A shopfront with no name in the directory, made of cells (#1443): what is laid, what one hit takes, what the paint
// before it does, and that nobody is ever sent to it.
//   node test/shop-front.mjs [--frames]   (LIST=1 prints every count)
// The made street always runs. The two shops at the head of Clay run on the city's own tiles and the real core where
// they are here (ENGINE_SF_DIST), hits and falling cells and all.
import assert from 'node:assert/strict'
import { lampTracker } from '../page/edit-reactions.ts'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rows } from '../page/edits.ts'
import { FRONT_DEPTH, FRONT_LOW, FRONT_OUT, FRONT_TOP, FRONT_TRADES, frontTrade, frontWidth, planFront } from '../page/shop-front.ts'
import { stockFront } from '../page/shop-props.ts'
import { roomOf, RUN_FLOATS, shopJoinery } from '../page/shop-joinery.ts'
import { DISPLAY_PANE, hasStoreInterior, rawShopToMeta, StreetFronts } from '../page/storefront-layout.ts'
import { synthesizeInteriorBlueprint } from '../page/interior-blueprint.ts'
import { createWalkInManager, fitStreetFrontage, startFrontShell, STREAM_RADIUS_M, walkInLocalToWorld, walkInWorldToLocal } from '../page/walkin-interiors.ts'
import { writeCoreEdits } from '../page/wasm.ts'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')
const GLASS = 11, WOOD = 10, STEEL = 12, LAMP = 15
const seedFor = (room, odd = 0) => {
  if (room === 1) return 30 + odd
  for (let s = 30; ; s++) if (s % 2 === odd && roomOf(undefined, s) === room) return s
}
const face = (over = {}) => ({ x: 5000, z: 5000, ground: 100, width: 49.6, nx: -0.1815, nz: -0.9834, seed: seedFor(2), canopy: false, canvas: 98, room: 2, ...over })

// ── The plan: inside its bounds, all six trades told apart across 32..96 cells, a door in a recess ──
const ALL_ROOMS = [0, 1, 2, 3, 4, 5]
const EXPECTED_TRADES = ['bar', 'salon', 'grocer', 'bakery', 'gifts', 'books']
assert.deepEqual(ALL_ROOMS.map(r => FRONT_TRADES[r]), EXPECTED_TRADES, 'all six room trades map cleanly')
const cellsOf = plan => {
  const cells = new Map()
  for (const [a, b, c, d, e, f, kind] of plan.boxes) for (let x = a; x < b; x++) for (let y = c; y < d; y++) for (let z = e; z < f; z++) cells.set(`${x},${y},${z}`, kind)
  return cells
}
const silhouettes = new Map()
for (const room of ALL_ROOMS) for (const width of [32, 37.2, 49.6, 65, 80, 96]) for (const slope of [0, 4, -4]) for (const canopy of [false, true]) for (const odd of [0, 1]) {
  const seed = seedFor(room, odd)
  const f = face({ width, room, canopy, seed }), W = frontWidth(f)
  assert.equal(frontTrade(f), EXPECTED_TRADES[room], `room ${room} at width ${width} has a recipe`)
  // Direct stockFront contract: strictly WOOD or glassStock (no DISPLAY_PANE, no STEEL/PLASTER/LAMP), strictly in bounds.
  if (!slope && !canopy && !odd) {
    const goods = [], depth = FRONT_DEPTH - 5, lo = 16, hi = W - 1
    stockFront(goods, EXPECTED_TRADES[room], { lo, hi, width: W, depth, seed })
    assert.ok(goods.length > 0, `${EXPECTED_TRADES[room]} at ${width} emits stock boxes`)
    for (const [x0, x1, y0, y1, z0, z1, kind] of goods) {
      assert.ok([x0, x1, y0, y1, z0, z1, kind].every(Number.isInteger), `integer stock coords for ${room}/${width}`)
      assert.ok(x0 < x1 && y0 < y1 && z0 < z1, `non-empty stock box for ${room}/${width}`)
      assert.ok(x0 >= 1 && x1 <= W - 1 && y0 >= 1 && y1 <= 23 && z0 >= 2 && z1 <= depth, `stock inside room bounds for ${room}/${width}: ${[x0, x1, y0, y1, z0, z1]}`)
      assert.ok(!(x0 < lo && z0 <= 8), `stock avoids door alcove for ${room}/${width}: ${[x0, x1, y0, y1, z0, z1]}`)
      const mat = kind & 15
      assert.ok(mat === WOOD || mat === GLASS, `stock uses WOOD or GLASS only (fitting_chip) for ${room}/${width}, got ${mat}`)
      if (mat === GLASS) {
        const ci = (kind >>> 8) & 255
        assert.ok(kind !== DISPLAY_PANE && (kind & 128) !== 0 && ci >= 16 && ci < 248, `glass stock uses glassStock class for ${room}/${width}`)
      }
    }
  }
  const pave = Array.from({ length: W }, (_, i) => Math.round(slope * (2 * i / W - 1)))
  const plan = planFront(f, pave), cells = cellsOf(plan), what = `${room} ${width} ${slope} ${canopy} ${odd}`
  assert.ok(plan.boxes.length > 0, `${what}: non-empty boxes`)
  for (const [a, b, c, d, e, g, kind] of plan.boxes) {
    assert.ok([a, b, c, d, e, g, kind].every(Number.isInteger) && a >= 0 && b <= W && a < b && c >= FRONT_LOW && d <= FRONT_TOP && e >= (kind ? FRONT_OUT : -13) && g <= FRONT_DEPTH, what)
    assert.ok(!kind || [GLASS, WOOD, STEEL, LAMP].includes(kind & 15), 'a hit on anything else asks the whole house whether it stands')
  }
  // Nothing written into the pavement before the wall.
  for (const [key, kind] of cells) { const [x, y, z] = key.split(',').map(Number); if (kind && z < 0) assert.ok(y > pave[x], `${what}: a post cuts into the pavement at ${key}`) }
  // Small amber bulbs. hue(3, 0) is the colour the shader lights as a street lamp: a white square at any hour.
  const bulbs = [...cells.values()].filter(kind => (kind & 15) === 15)
  assert.ok(bulbs.length <= plan.lamps.length * 4 && !bulbs.some(kind => kind >>> 8 === 46), `${what}: ${bulbs.length} cells of lamp`)
  assert.ok(plan.panes.length >= 6 && plan.lamps.length >= 3, `${what}: ${plan.panes.length} panes, ${plan.lamps.length} lamps`)
  // Every lamp light position hangs in air (not buried in stock or its own bulb).
  for (const { at: [lx, ly, lz] } of plan.lamps) {
    assert.ok(!cells.get(`${Math.floor(lx)},${Math.floor(ly - 1.5)},${Math.floor(lz)}`), `${what}: lamp at ${[lx, ly, lz]} buried in solid cell`)
  }
  // The recess is open from the street to the door, on the side the painted door is (street-goods.ts keeps it clear).
  const at = odd ? W - 9 : 9, foot = pave[at] + 8
  for (let z = -3; z < 7; z++) assert.ok(!cells.get(`${at},${foot},${z}`), `${what}: something stands in the doorway`)
  assert.ok(cells.get(`${at},${foot},8`), `${what}: no door at the back of the recess`)
  if (width === 49.6 && !slope && !canopy && !odd) {
    const seen = new Set()
    for (const [key, kind] of cells) { const [x, y, z] = key.split(',').map(Number); if (kind && z > 0 && z < 9 && y > 6 && y < 22 && x > 16) seen.add(`${x},${y}`) }
    silhouettes.set(room, seen)
  }
}
for (let i = 0; i < ALL_ROOMS.length; i++) for (let j = i + 1; j < ALL_ROOMS.length; j++) {
  const a = silhouettes.get(ALL_ROOMS[i]), b = silhouettes.get(ALL_ROOMS[j]), apart = a.symmetricDifference(b).size
  assert.ok(apart > 30, `${EXPECTED_TRADES[i]} and ${EXPECTED_TRADES[j]} windows differ by only ${apart} cells`)
}
assert.equal(frontTrade(face({ room: 6 })), undefined, 'an unknown room stays painted')
assert.equal(frontTrade(face({ width: 30 })), undefined, 'a front too narrow for the recess stays painted')
assert.equal(frontTrade(face({ width: 31.9 })), undefined, 'a front below 3.2 m stays painted')
assert.equal(frontTrade(face({ width: 96.1 })), undefined, 'a front wider than 9.6 m stays painted')
assert.ok(!hasStoreInterior('front'))

// ── 6-connectivity & lamp clearance across ALL 6 trades, widths 32..96, and angled streets ──
for (const room of ALL_ROOMS) for (const width of [32, 49.6, 96]) for (const deg of [0, 10.5, 35, 45]) {
  const rad = deg * Math.PI / 180, nx = -Math.sin(rad), nz = -Math.cos(rad)
  const f = face({ width, room, nx, nz, seed: seedFor(room, deg === 35 ? 1 : 0) })
  const deep = (x, z) => -((x + 0.5 - f.x) * f.nx + (z + 0.5 - f.z) * f.nz)
  const land = { ground_at: () => f.ground, top_at: () => 7, feet_at: (x, z) => deep(x, z) > 0 ? f.ground + 90 : f.ground + 1 }
  const fit = fitStreetFrontage({ id: 't', name: '', category: 'front', front: f, x: f.x / 10, z: f.z / 10, nx, nz }, land)
  assert.ok(fit && fit.front, `fitStreetFrontage succeeds for ${EXPECTED_TRADES[room]} w=${width} deg=${deg}`)
  const edit = startFrontShell(fit, fit.front).step(Infinity)
  const shell = new Map(), words = edit.words
  for (let i = 2; i < words.length; i += 5) for (let x = words[i]; x < words[i + 1]; x++) if (words[i + 4]) shell.set(`${x},${words[i + 2]},${words[i + 3]}`, words[i + 4])
  const loose = new Set(shell.keys()), queue = []
  const near = ([x, y, z]) => [[x + 1, y, z], [x - 1, y, z], [x, y + 1, z], [x, y - 1, z], [x, y, z + 1], [x, y, z - 1]]
  for (const key of loose) if (Number(key.split(',')[1]) === f.ground + FRONT_LOW) queue.push(key)
  for (const key of queue) loose.delete(key)
  while (queue.length) for (const c of near(queue.pop().split(',').map(Number))) if (loose.delete(c.join())) queue.push(c.join())
  assert.equal(loose.size, 0, `${EXPECTED_TRADES[room]} w=${width} deg=${deg}: ${loose.size} cells hang in the air, one at ${[...loose][0]}`)
  for (const { at: [lx, ly, lz] } of fit.front.lamps) {
    const [wx, wy, wz] = walkInLocalToWorld(fit, lx / 10, (ly - 1.5) / 10, lz / 10)
    assert.ok(!shell.has(`${Math.floor(wx)},${Math.floor(wy)},${Math.floor(wz)}`), `${EXPECTED_TRADES[room]} w=${width} deg=${deg}: world lamp buried`)
  }
}

// ── A world of cells: `base` with edits over it, or the real core ──
function madeStreet(f) {
  const memory = new WebAssembly.Memory({ initial: 1 }), over = new Map(), edits = []
  const deep = (x, z) => -((x + 0.5 - f.x) * f.nx + (z + 0.5 - f.z) * f.nz)
  // The house's own shop window is in the wall's face, as the core makes it, with an open door beside it.
  const own = (x, y, z) => y > f.ground + 6 && y < f.ground + 26 && deep(x, z) <= 1.2 ? (x & 7 ? 255 << 8 | GLASS : 0) : 9
  const base = (x, y, z) => y <= f.ground ? 7 : deep(x, z) > 0 && y < f.ground + 90 ? own(x, y, z) : 0
  const touched = [], runs = []
  return {
    memory, over, edits,
    ground_at: () => f.ground, top_at: () => 7, feet_at: (x, z) => deep(x, z) > 0 ? f.ground + 90 : f.ground + 1,
    world_kind: (x, y, z) => over.get(`${x},${y},${z}`) ?? base(x, y, z),
    bay_street_face_count: () => 1,
    bay_street_faces_local(ox, oz) {
      const hit = touched.some(b => Math.abs((b[0] + b[3]) / 2 - f.x) < 40 && Math.abs((b[2] + b[5]) / 2 - f.z) < 40)
      new Float32Array(memory.buffer, 0, RUN_FLOATS).set([f.x - ox, f.ground, f.z - oz, f.width, f.nx, f.nz, f.seed, f.canopy ? 1 : 0, hit ? 1 : 0, 0, 39, f.canvas])
      return 0
    },
    // To the cell, as the core's is.
    world_trim_edited: (x, y, z, u, v, w) => +runs.some(r => r[0] <= u && r[1] > x && r[2] >= y && r[2] <= v && r[3] >= z && r[3] <= w),
    write(edit) {
      for (let i = 2, w = edit.words; i < w.length; i += 5) for (let x = w[i]; x < w[i + 1]; x++) over.set(`${x},${w[i + 2]},${w[i + 3]}`, w[i + 4])
      if (!edit.walkInShell) {
        touched.push(edit.box)
        for (let i = 2, w = edit.words; i < w.length; i += 5) runs.push([w[i], w[i + 1], w[i + 2], w[i + 3]])
      }
      edits.push(edit)
      return edits.length
    },
  }
}
const hud = { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) }
/** The walk-in manager as the page makes it, over `land`; `live` says which edits still stand. */
function managerOver(land, fronts, live = new Set(), late = 0, on = true) {
  const log = [], waiting = []
  let clock = 0
  // The page's world takes an edit some frames after it is given (paged-runtime.ts): `late` frames here.
  const land1 = () => { while (waiting.length && waiting[0].at <= clock) land.write(waiting.shift().edit) }
  const put = edit => { log.push(edit); if (late) waiting.push({ at: clock + late, edit }); else land.write(edit); return log.length }
  const placed = []
  const manager = createWalkInManager({ shopWindows: on, fronts, device: {}, format: 'rgba16float', pieces: { add: () => ({ destroy() {} }) }, hud, input: { push: () => () => {} }, land,
    changes: { get editCount() { return log.length }, editsSince: n => log.slice(n) },
    lay: edit => { const n = put({ ...edit, walkInShell: true }); live.add(n); return n }, shellRetained: n => live.has(n),
    retire: seqs => { for (const n of seqs) live.delete(n); return true },
    cut: put, onPlacement: fit => placed.push(fit), blueprintFor: p => { assert.ok(!p.front, 'a front has no room'); return synthesizeInteriorBlueprint(p) } })
  if (late) { const frame = manager.frame; manager.frame = (...a) => { clock++; land1(); return frame.apply(manager, a) } }
  return { manager, log, live, placed, put }
}
const front = face(), frontAt = out => ({ x: (front.x + front.nx * out * 10) / 10, z: (front.z + front.nz * out * 10) / 10 })
const look = Math.atan2(-front.nx, front.nz)
const drive = (manager, out, frames = 90, named = [], yaw = look) => {
  for (let i = 0; i < frames; i++) manager.frame(1 / 60, { ...frontAt(out), y: front.ground / 10 + 1.7, yaw, onFoot: true, driving: false }, named)
}
const materials = data => { const n = {}; for (let i = 0; i < data.length; i += 20) n[-data[i + 3]] = (n[-data[i + 3]] ?? 0) + 1; return n }
const panels = (land, fronts, on = true) => materials(shopJoinery(land, front.x, front.z - 60, [], [], undefined, on, fronts).data)

{
  const land = madeStreet(front), fronts = new StreetFronts()
  // Without the switch the paint is as it was, and no list is made.
  const off = panels(land, fronts, false)
  assert.ok(off[1] === 1 && off[4] === 2 && fronts.revision === 0, 'without the switch nothing is published')
  assert.deepEqual(panels(land, fronts), off, 'a front not yet laid keeps all its paint')
  assert.equal(fronts.list.length, 1)

  const { manager, log, live, placed, put } = managerOver(land, fronts)
  drive(manager, 12)
  assert.equal(manager.shopStats().fronts, 1, 'the front is made as one comes near')
  assert.equal(log.length, 1)
  const laid = panels(land, fronts)
  assert.ok(!laid[1] && !laid[4] && !laid[5], 'no painted window, pier or end where the real one stands')
  assert.ok(laid[2] === 1 && laid[3] === 1, 'its board stays')
  assert.ok(!off[6] && laid[6] === 1 && laid[7] === 1, 'a front has its cloth, on a house with no awning too')
  // Its lamps light the room: each asks for its own bulb's cell first, and a probe beside a small one finds it gone.
  const lit = []
  manager.lights({ addPoint: (...a) => lit.push(a), addSpot: () => assert.fail('a front has no spots') })
  assert.equal(lit.length, planFront(front, Array(frontWidth(front)).fill(0)).lamps.length, 'every lamp of a whole front is lit')
  for (const [x, y, z] of lit) assert.ok(!land.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)), 'its light hangs free, not shut in its own bulb')
  // The page gives a lamp somebody places a wide white light of its own. One of those per shop was a blot on the wet road.
  const placedLamps = [], track = lampTracker(placedLamps)
  track(log[0])
  assert.equal(placedLamps.length, 0, 'a front lights its own lamps')
  track(rows([0, 2, 5, 5, 15 | 43 << 8], [0, 5, 5, 2, 6, 6]))
  assert.equal(placedLamps.length, 1, 'a lamp somebody places still gives light')
  // Nobody is sent there.
  const id = manager.shopStats().active[0].id
  assert.ok(!placed.length && !manager.isWalkInReady(id) && manager.currentPlace === null && manager.blueprintFor(id) === undefined)
  assert.equal(manager.ensureShop({ id, name: '', category: 'front', front, x: front.x / 10, z: front.z / 10, nx: front.nx, nz: front.nz }), null, 'a front is never a door to go in by')

  // Every cell hangs on to another: a post lost between two columns of a turned wall would leave its lamp in the air.
  const shell = new Map()
  const words = log[0].words
  for (let i = 2; i < words.length; i += 5) for (let x = words[i]; x < words[i + 1]; x++) if (words[i + 4]) shell.set(`${x},${words[i + 2]},${words[i + 3]}`, words[i + 4])
  const loose = new Set(shell.keys()), queue = []
  const near = ([x, y, z]) => [[x + 1, y, z], [x - 1, y, z], [x, y + 1, z], [x, y - 1, z], [x, y, z + 1], [x, y, z - 1]]
  for (const key of loose) if (Number(key.split(',')[1]) === front.ground + FRONT_LOW) queue.push(key)
  for (const key of queue) loose.delete(key)
  while (queue.length) for (const c of near(queue.pop().split(',').map(Number))) if (loose.delete(c.join())) queue.push(c.join())
  assert.equal(loose.size, 0, `${loose.size} cells hang in the air, one at ${[...loose][0]}`)

  // The painted board hangs 3.1 cells out (shop-joinery.ts quad 2). A cell of the front that stands further out there
  // shows as an upright line across the shop's sign.
  const corner = (Math.abs(front.nx) + Math.abs(front.nz)) / 2
  for (const key of shell.keys()) {
    const [x, y, z] = key.split(',').map(Number)
    if (y - front.ground >= 31) assert.ok((x + 0.5 - front.x) * front.nx + (z + 0.5 - front.z) * front.nz + corner < 3.1, `the front pokes through its painted board at ${key}`)
  }

  // The frame the cloth is drawn over stays inside it: over the lining, under the slope, behind the hem (quads 22, 6, 7).
  for (const key of shell.keys()) {
    const [x, y, z] = key.split(',').map(Number), v = y - front.ground
    const out = (x + 0.5 - front.x) * front.nx + (z + 0.5 - front.z) * front.nz
    if (out < 4 || v < 20) continue
    assert.ok(v >= 26.48 && out + corner < 13.8 && v + 1 < 32.35 - (out + corner - 2.6) * 3 / 11.2, `the frame shows through the cloth at ${key}`)
  }

  // One hole in one pane: the rest of that pane follows, and nothing else.
  const fit = fitStreetFrontage({ id, name: '', category: 'front', front, x: 0, z: 0 }, land)
  const before = new Map(land.over)
  const local = (x, z) => walkInWorldToLocal(fit, (x + 0.5) / 10, (z + 0.5) / 10).map(v => Math.floor(v * 10))
  const pane = fit.front.panes[0]
  const [key] = [...before].find(([key, kind]) => { const [x, y, z] = key.split(',').map(Number), [lx, lz] = local(x, z); return (kind & 15) === GLASS && lz === 0 && y === front.ground + 12 && lx === pane[0] + 5 })
  const [hx, hy, hz] = key.split(',').map(Number)
  put(rows([hx, hx + 1, hy, hz, 0], [hx, hy, hz, hx + 1, hy + 1, hz + 1]))
  drive(manager, 12, 5)
  let gone = 0
  for (const [key, kind] of before) {
    if (land.over.get(key) === kind) continue
    const [x, y, z] = key.split(',').map(Number), [lx, lz] = local(x, z), ly = y - front.ground
    assert.ok((kind & 15) === GLASS && lx >= pane[0] && lx < pane[1] && ly >= pane[2] && ly < pane[3] && lz === 0, `a hit on one pane took ${key}`)
    gone++
  }
  assert.ok(gone > 150 && [...land.over].every(([key, kind]) => { const [x, y, z] = key.split(',').map(Number), [lx, lz] = local(x, z), ly = y - front.ground; return (kind & 15) !== GLASS || lz !== 0 || lx < pane[0] || lx >= pane[1] || ly < pane[2] || ly >= pane[3] }), `the whole pane goes (${gone} cells)`)
  assert.equal(log.length, 3, 'one edit clears it, once')
  const hit = panels(land, fronts)
  assert.ok(hit[2] === 1 && hit[3] === 1 && !hit[1], 'a broken pane leaves the board and brings no paint back')
  assert.equal(hit[6], 1, 'a broken pane leaves the cloth')
  // The sheet over the bar stands right behind the cloth.
  const high = fit.front.panes.find(p => p[2] > 20 && p[4] === 0)
  const [top] = [...land.over].find(([key, kind]) => { const [x, y, z] = key.split(',').map(Number), [lx, lz] = local(x, z); return (kind & 15) === GLASS && lz === 0 && y === front.ground + high[2] + 2 && lx === high[0] + 5 })
  const [tx, ty, tz] = top.split(',').map(Number)
  put(rows([tx, tx + 1, ty, tz, 0], [tx, ty, tz, tx + 1, ty + 1, tz + 1]))
  drive(manager, 12, 5)
  assert.equal(panels(land, fronts)[6], 1, 'nor does the pane behind it')
  // One cell of its frame gone takes the cloth, and the cloth alone.
  const [beam] = [...land.over].find(([key, kind]) => { const [x, y, z] = key.split(',').map(Number), [, lz] = local(x, z); return kind && y === front.ground + 27 && lz === -8 })
  const [fx, fy, fz] = beam.split(',').map(Number)
  put(rows([fx, fx + 1, fy, fz, 0], [fx, fy, fz, fx + 1, fy + 1, fz + 1]))
  const torn = panels(land, fronts)
  assert.ok(!torn[6] && !torn[7] && torn[2] === 1, 'a hit on the awning takes the cloth and leaves the board')

  // Away until it is let go, the paint does not come back over the hole. Back again, only that pane is out.
  drive(manager, 90, 120, [], look)
  assert.equal(manager.shopStats().fronts, 0)
  assert.equal(live.size, 0)
  const away = panels(land, fronts)
  assert.ok(!away[1] && away[2] === 1, 'far off, a damaged front keeps its board and shows its wall')
  // A hit on the wall right behind the board takes the board.
  const b = [Math.floor(front.x - 2), front.ground + 33, Math.floor(front.z - 2)]
  put(rows([b[0], b[0] + 3, b[1], b[2], 0], [...b, b[0] + 3, b[1] + 1, b[2] + 3]))
  assert.ok(!panels(land, fronts)[2], 'a hit on the board takes the board')
  console.log(`shop-front: made street: ${shell.size} cells and ${words.length * 4 >> 10} KB a front, one pane of ${gone} cells goes for one cell hit`)
}
{
  // A world late to take the shell still shows the house's own window there, glass and gaps. That is no broken pane.
  const land = madeStreet(front), fronts = new StreetFronts()
  panels(land, fronts)
  const { manager, log, put } = managerOver(land, fronts, new Set(), 6)
  drive(manager, 12, 120)
  assert.equal(log.length, 1, `nobody has touched it, and ${log.length - 1} cuts were made in it`)
  const [key] = [...land.over].find(([key, kind]) => (kind & 15) === GLASS && Number(key.split(',')[1]) === front.ground + 12)
  const [x, y, z] = key.split(',').map(Number)
  put(rows([x, x + 1, y, z, 0], [x, y, z, x + 1, y + 1, z + 1]))
  drive(manager, 12, 120)
  assert.equal(log.length, 3, 'one hit and one edit for the rest of the pane, however late the world is')
}
{
  // A directory shop with its own walk-in room (`hasStoreInterior`) is not made twice, while a non-food
  // directory listing (`pharmacy`) still receives a carved 3D storefront instead of a flat sticker; steep hills have none.
  const land = madeStreet(front), fronts = new StreetFronts()
  panels(land, fronts)
  const { manager: mWalkIn } = managerOver(land, fronts)
  drive(mWalkIn, 12, 60, [{ id: 'named', name: 'Named', category: 'coffee', x: front.x / 10, z: front.z / 10, nx: front.nx, nz: front.nz, widthM: 6 }])
  assert.ok(!mWalkIn.shopStats().active.some(s => s.id.startsWith('front:')), 'a named walk-in shop is not made twice')
  const { manager: mNonFood } = managerOver(madeStreet(front), fronts)
  drive(mNonFood, 12, 60, [{ id: 'named', name: 'Named', category: 'pharmacy', x: front.x / 10, z: front.z / 10, nx: front.nx, nz: front.nz, widthM: 6 }])
  assert.ok(mNonFood.shopStats().active.some(s => s.id.startsWith('front:')), 'a non-walk-in named shop still gets a real 3D storefront')
  const steep = { ...madeStreet(front), ground_at: x => front.ground + Math.round((x - front.x) / 3), feet_at: (x, z) => madeStreet(front).feet_at(x, z) }
  assert.equal(fitStreetFrontage({ id: 'x', name: '', category: 'front', front, x: 0, z: 0 }, { ...steep, feet_at: x => front.ground + 1 + Math.round((x - front.x) / 3) }), null)
  assert.ok(STREAM_RADIUS_M > 20)
}

// ── The head of Clay, on the city's own tiles ──
const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
if (!existsSync(join(root, 'current.json'))) console.log('shop-front: no city tiles here')
else {
  const { release } = JSON.parse(readFileSync(join(root, 'current.json')))
  const module = await WebAssembly.compile(readFileSync(process.env.CORE ?? join(here, 'page/core.wasm')))
  const city = async (east = 208) => {
    const { exports: c } = await WebAssembly.instantiate(module)
    // Not openCity (#3229): painted fronts are on the tiles' own buildings; the page's city has generated houses on these streets, and no painted front.
    c.bay_begin()
    for (let x = 205; x <= east; x++) for (let z = 262; z <= 267; z++) {
      const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${x}_${z}.bay`)), at = c.bay_room(tile.length)
      new Uint8Array(c.memory.buffer, at, tile.length).set(tile)
      assert.ok(c.bay_load())
    }
    return c
  }
  const EYE = [519970, 668909]
  const listed = c => { const fronts = new StreetFronts(); shopJoinery(c, ...EYE, [], [], undefined, true, fronts); return fronts.list }
  // Between the two on Clay itself: round the corner on Powell the game puts named shops on the same kind of wall.
  const near = f => Math.hypot(f.x - 520105, f.z - 668941)
  const count = (c, f) => {
    // The whole house front, so that what falls upstairs is counted too.
    const cells = new Map(), r = 70
    for (let y = f.ground - 10; y < f.ground + 190; y++) for (let x = Math.floor(f.x) - r; x < f.x + r; x++) for (let z = Math.floor(f.z) - 45; z < f.z + 45; z++) {
      const kind = c.world_kind(x, y, z)
      if (kind) cells.set(((y - f.ground + 10) * 200 + (x - Math.floor(f.x) + r)) * 200 + z - Math.floor(f.z) + 45, kind)
    }
    return cells
  }
  const lost = (a, b, f) => {
    let shop = 0, over = 0
    for (const [key] of a) if (!b.has(key)) { if (Math.floor(key / 40000) - 10 < FRONT_TOP) shop++; else over++ }
    return { shop, over }
  }
  /** The first thing a ray from a man on the pavement meets, going in at `u` cells along the wall and `v` up. */
  const pick = (c, f, u, v) => {
    for (let out = 20; out > -FRONT_DEPTH; out -= 0.25) {
      const at = [Math.floor(f.x + f.nz * u + f.nx * out), f.ground + v, Math.floor(f.z - f.nx * u + f.nz * out)]
      if (c.world_kind(...at)) return { at, kind: c.world_kind(...at), out }
    }
    return null
  }
  for (const room of [0, 2, 4, 5]) {
    const plain = await city()
    const f = listed(plain).filter(f => f.room === room && frontTrade(f)).sort((a, b) => near(a) - near(b))[0]
    assert.ok(f && near(f) < 400, `trade ${FRONT_TRADES[room]} stands near the head of Clay`)
    // The middle of a front pane: along the wall the plan's cells run the other way from the pavement's right hand.
    const plan = planFront(f, Array(frontWidth(f)).fill(0)), sheet = plan.panes.find(p => p[4] === 0 && p[5] === 1 && p[2] < 14)
    const u = plan.width / 2 - (sheet[0] + sheet[1]) / 2
    const whole = count(plain, f), hit = pick(plain, f, u, 14)
    plain.bodies_blast(...hit.at, 1, -1, 0)
    const painted = lost(whole, count(plain, f), f)

    const c = await city(), land = Object.assign(Object.create(c), { write: edit => writeCoreEdits(c, edit.words, -1, undefined, !!edit.walkInShell) })
    for (const name of ['memory', 'world_kind', 'feet_at', 'ground_at', 'top_at', 'bay_street_faces_local', 'bay_street_face_count', 'world_trim_edited']) Object.defineProperty(land, name, { value: c[name] })
    const fronts = new StreetFronts(), { manager, log } = managerOver(land, fronts)
    shopJoinery(land, ...EYE, [], [], undefined, true, fronts)
    const eye = { x: (f.x + f.nx * 90) / 10, z: (f.z + f.nz * 90) / 10, y: f.ground / 10 + 1.7, yaw: Math.atan2(-f.nx, f.nz), onFoot: true, driving: false }
    const walk = frames => { for (let i = 0; i < frames; i++) manager.frame(1 / 60, eye, []) }
    walk(200)
    const mine = manager.shopStats().active.find(s => s.distanceM < 9.5)
    assert.ok(mine, `the ${frontTrade(f)} at ${(f.x / 10).toFixed(1)} is made`)
    const stood = count(c, f), first = pick(c, f, u, 14)
    assert.equal(first.kind & 15, GLASS, 'a pane is what one meets first')
    const edits = log.length
    c.bodies_blast(...first.at, 1, -1, 0)
    // The page puts its own hit in the log; here the solver has it already, so only the manager is told.
    log.push({ words: Int32Array.of(1, 1, first.at[0], first.at[0] + 1, first.at[1], first.at[2], 0), box: [first.at[0] - 4, first.at[1] - 4, first.at[2] - 4, first.at[0] + 5, first.at[1] + 5, first.at[2] + 5] })
    walk(40)
    const open = count(c, f), pane = lost(stood, open, f), item = pick(c, f, u, 14)
    assert.ok(item && item.out < -1, 'the way to the goods is open')
    c.bodies_blast(...item.at, 1, -1, 0)
    const after = lost(open, count(c, f), f)
    console.log(`shop-front: ${frontTrade(f)} at ${(f.x / 10).toFixed(1)}: one hit takes ${painted.shop} cells of the painted shop and ${painted.over} upstairs; of the real one a pane of ${pane.shop} and ${pane.over} upstairs, the next ${after.shop} of the goods and ${after.over} upstairs (${log.length - edits} edits)`)
    assert.equal(pane.over + after.over, 0, 'nothing upstairs falls for a pane or for a tin')
    assert.ok(pane.shop > 100 && pane.shop < 260 && after.shop > 0 && after.shop < 80)
  }

  // Down five blocks of Clay by car, then back on foot, with every shop the directory names along the way: only the
  // fronts of the recipe are made of cells for whoever drives, and what somebody on foot opens is the room that
  // opens without the switch, to the cell.
  const places = join(root, '../bay/places.json')
  if (existsSync(places)) {
    const payload = JSON.parse(readFileSync(places)), all = payload.shops.map(s => rawShopToMeta(s, payload))
    const start = [51995, 66890.5], along = [0.9834, -0.1815], length = 500
    const travel = async on => {
      const c = await city(212), made = new Map()
      const land = Object.assign(Object.create(c), { write: edit => writeCoreEdits(c, edit.words, -1, undefined, !!edit.walkInShell) })
      for (const name of ['memory', 'world_kind', 'feet_at', 'ground_at', 'top_at', 'bay_street_faces_local', 'bay_street_face_count', 'world_trim_edited']) Object.defineProperty(land, name, { value: c[name] })
      const fronts = new StreetFronts(), { manager, log, placed } = managerOver(land, fronts, new Set(), 0, on)
      const pass = (from, to, step, onFoot) => {
        for (let m = from; step > 0 ? m <= to : m >= to; m += step) {
          const x = start[0] + along[0] * m, z = start[1] + along[1] * m
          if (m % 20 === 0) shopJoinery(land, x * 10, z * 10, [], [], undefined, true, fronts)
          const near = all.filter(p => (on || hasStoreInterior(p.category)) && Math.hypot(p.x - x, p.z - z) < 110)
          const yaw = Math.atan2(along[0] * step, -along[1] * step)
          for (let i = 0; i < 24; i++) {
            const before = log.length
            manager.frame(1 / 60, { x, z, y: c.ground_at(Math.round(x * 10), Math.round(z * 10)) / 10 + 1.7, yaw, onFoot, driving: !onFoot }, near)
            for (const event of manager.shopStats().events) if (event.editBytes) made.set(event.id, log[before])
          }
        }
      }
      pass(0, length, 4, false)
      const driven = [...made.keys()]
      pass(length, 0, -4, true)
      return { made, driven, log, placed }
    }
    const [off, on] = [await travel(false), await travel(true)]
    const named = on.driven.filter(id => !id.startsWith('front:'))
    assert.deepEqual(named, [], `${named.length} shops with no recipe were made of cells for a car on Clay`)
    assert.ok(on.driven.length >= 2 && !off.driven.length, 'the recipe\'s own fronts are made, and none without the switch')
    const rooms = [...on.made].filter(([id]) => !id.startsWith('front:'))
    assert.deepEqual(rooms.map(([id]) => id).sort(), [...off.made.keys()].sort(), 'the same doors open on foot with the switch as without')
    assert.ok(rooms.length >= 3, `${rooms.length} rooms opened on foot`)
    for (const [id, edit] of rooms) assert.deepEqual(edit.words, off.made.get(id).words, `${id} is another room with the switch on`)
    console.log(`shop-front: ${length} m of Clay: ${on.driven.length} fronts of the recipe by car, and ${rooms.length} named shops the same on foot with the switch as without`)
  }
}
console.log('shop-front: ok')
