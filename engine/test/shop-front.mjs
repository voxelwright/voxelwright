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
import { DEEP_DEPTH, deepTrade, FRONT_DEPTH, FRONT_LOW, FRONT_TOP, frontTrade, frontWidth, planFront } from '../page/shop-front.ts'
import { roomOf, RUN_FLOATS, shopJoinery } from '../page/shop-joinery.ts'
import { hasStoreInterior, rawShopToMeta, StreetFronts } from '../page/storefront-layout.ts'
import { synthesizeInteriorBlueprint } from '../page/interior-blueprint.ts'
import { createWalkInManager, fitStreetFrontage, hallHasRoom, startFrontShell, STREAM_RADIUS_M, walkInWorldToLocal } from '../page/walkin-interiors.ts'
import { writeCoreEdits } from '../page/wasm.ts'
import { createLab, loadCar } from './lib/drive-lab.mjs'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')
const GLASS = 11, WOOD = 10, STEEL = 12, LAMP = 15
const seedFor = room => { for (let s = 30; ; s++) if (roomOf(undefined, s) === room) return s }
const face = (over = {}) => ({ x: 5000, z: 5000, ground: 100, width: 49.6, nx: -0.1815, nz: -0.9834, seed: seedFor(2), canopy: false, canvas: 98, room: 2, ...over })

// ── The plan: inside its bounds, two trades told apart, a door in a recess ──
const level = Array(48).fill(0)
const cellsOf = plan => {
  const cells = new Map()
  for (const [a, b, c, d, e, f, kind] of plan.boxes) for (let x = a; x < b; x++) for (let y = c; y < d; y++) for (let z = e; z < f; z++) cells.set(`${x},${y},${z}`, kind)
  return cells
}
const silhouettes = []
for (const deep of [false, true]) for (const room of deep ? [2] : [2, 5]) for (const width of [37.2, 44, 49.6, 58, 64.9]) for (const slope of [0, 4, -4]) for (const canopy of [false, true]) for (const odd of [0, 1]) {
  let seed = seedFor(room)
  while (seed % 2 !== odd || roomOf(undefined, seed) !== room) seed++
  const f = face({ width, room, canopy, seed }), W = frontWidth(f)
  const pave = Array.from({ length: W }, (_, i) => Math.round(slope * (2 * i / W - 1)))
  const plan = planFront(f, pave, deep), cells = cellsOf(plan), what = `${deep ? 'hall ' : ''}${room} ${width} ${slope} ${canopy} ${odd}`
  assert.equal(plan.depth, deep ? DEEP_DEPTH : FRONT_DEPTH)
  for (const [a, b, c, d, e, g, kind] of plan.boxes) {
    assert.ok([a, b, c, d, e, g, kind].every(Number.isInteger) && a >= 0 && b <= W && a < b && c >= FRONT_LOW && d <= FRONT_TOP && e >= -13 && g <= plan.depth, what)
    assert.ok(!kind || [GLASS, WOOD, STEEL, LAMP].includes(kind & 15), 'a hit on anything else asks the whole house whether it stands')
  }
  // Nothing written into the pavement before the wall.
  for (const [key, kind] of cells) { const [x, y, z] = key.split(',').map(Number); if (kind && z < 0) assert.ok(y > pave[x], `${what}: a post cuts into the pavement at ${key}`) }
  // Small amber bulbs. hue(3, 0) is the colour the shader lights as a street lamp: a white square at any hour.
  const bulbs = [...cells.values()].filter(kind => (kind & 15) === 15)
  assert.ok(bulbs.length <= plan.lamps.length * (deep ? 10 : 4) && !bulbs.some(kind => kind >>> 8 === 46), `${what}: ${bulbs.length} cells of lamp`)
  assert.ok(plan.panes.length >= 6 && plan.lamps.length >= 2, `${what}: ${plan.panes.length} panes`)
  // The recess is open from the street to the door, on the side the painted door is (street-goods.ts keeps it clear).
  const at = odd ? W - 9 : 9, foot = pave[at] + 8
  for (let z = -3; z < 7; z++) assert.ok(!cells.get(`${at},${foot},${z}`), `${what}: something stands in the doorway`)
  assert.ok(cells.get(`${at},${foot},8`), `${what}: no door at the back of the recess`)
  if (deep) {
    // What a car drives through (core bodies/breach.rs) is thin: seen from the street nothing between the piers, up to
    // the lamps, is more than 3 cells of the world through on a turned wall, and no post runs on up over its roof.
    const [lo, hi] = odd ? [3, W - 17] : [17, W - 3]
    let floor = 6
    while (!cells.get(`${(lo + hi) >> 1},${floor},40`)) floor--
    for (let x = lo; x < hi; x++) for (let y = floor + 1; y < 24; y++) for (let z = -1, run = 0; z < DEEP_DEPTH - 8; z++) {
      run = cells.get(`${x},${y},${z}`) ? run + 1 : 0
      assert.ok(run <= 2, `${what}: ${run} cells through at ${x},${y},${z}`)
    }
    assert.ok(floor <= Math.min(...pave.slice(lo, hi)), `${what}: the floor is a step up from the pavement before the window`)
  }
  if (!deep && width === 49.6 && !slope && !canopy && !odd) {
    const seen = new Set()
    for (const [key, kind] of cells) { const [x, y, z] = key.split(',').map(Number); if (kind && z > 0 && z < 9 && y > 6 && y < 22 && x > 16) seen.add(`${x},${y}`) }
    silhouettes.push(seen)
  }
}
{
  const [a, b] = silhouettes, apart = a.symmetricDifference(b).size
  assert.ok(apart > 60, `the grocer's window and the bookshop's differ by ${apart} cells`)
}
assert.equal(frontTrade(face({ room: 0 })), undefined, 'a trade with no goods of its own stays painted')
assert.equal(frontTrade(face({ width: 30 })), undefined, 'a front too narrow for the recess stays painted')
assert.ok(!hasStoreInterior('front'))
{
  // A hall keeps off its neighbours' rooms, and of two that would meet one is a hall, whichever is asked first.
  const a = face({ nx: 0, nz: -1, x: 5000, z: 5000 }), behind = z => face({ nx: 0, nz: 1, x: 5010, z }), book = face({ nx: 0, nz: 1, x: 5010, z: 5080, room: 5 })
  assert.ok(hallHasRoom(a, [a], []) && hallHasRoom(a, [a, behind(5140)], []), 'nothing in its way')
  const both = [a, behind(5100)]
  assert.deepEqual(both.map(f => hallHasRoom(f, both, [])), [true, false], 'back to back one of them is a hall')
  assert.ok(!hallHasRoom(a, [a, book], []) && !deepTrade(book), 'and none through the back of a bookshop')
  const named = category => [{ id: 'n', name: 'N', category, x: 501, z: 512, nx: 0, nz: 1, widthM: 6 }]
  assert.ok(!hallHasRoom(a, [a], named('deli')) && hallHasRoom(a, [a], named('pharmacy')), 'nor into a room one can walk into')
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
  assert.equal(lit.length, planFront(front, Array(frontWidth(front)).fill(0), true).lamps.length, 'every lamp of a whole front is lit')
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
  // A shop of the directory on the same wall has its own way (walkin-interiors.ts `measure`), and a hill too steep has none.
  const land = madeStreet(front), fronts = new StreetFronts()
  panels(land, fronts)
  const { manager } = managerOver(land, fronts)
  drive(manager, 12, 60, [{ id: 'named', name: 'Named', category: 'pharmacy', x: front.x / 10, z: front.z / 10, nx: front.nx, nz: front.nz, widthM: 6 }])
  assert.ok(!manager.shopStats().active.some(s => s.id.startsWith('front:')), 'a named shop is not made twice')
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
    c.bay_begin()
    c.bay_style(1)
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
    for (let out = 20; out > -DEEP_DEPTH; out -= 0.25) {
      const at = [Math.floor(f.x + f.nz * u + f.nx * out), f.ground + v, Math.floor(f.z - f.nx * u + f.nz * out)]
      if (c.world_kind(...at)) return { at, kind: c.world_kind(...at), out }
    }
    return null
  }
  for (const room of [2, 5]) {
    const plain = await city()
    const f = listed(plain).filter(f => f.room === room && frontTrade(f)).sort((a, b) => near(a) - near(b))[0]
    assert.ok(f && near(f) < 400, 'both trades stand at the head of Clay')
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

  // A car through the grocer's window: straight and from either side of a street that climbs across it, at 30 and 40 mph.
  // It ends inside with the piers standing, and no more of the house comes down than when the same crash meets the
  // painted front. (The core stopped it at the glass, and called the sloping pavement a wall: #1443.)
  {
    const lay = c => { c.bay_begin(); c.bay_style(1); for (let x = 205; x <= 208; x++) for (let z = 262; z <= 267; z++) { const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${x}_${z}.bay`)), at = c.bay_room(tile.length); new Uint8Array(c.memory.buffer, at, tile.length).set(tile); c.bay_load() } }
    const car = loadCar('saloon')
    const crash = (real, mph, degrees) => {
      const lab = createLab(module, lay), c = lab.core, land = Object.create(c)
      for (const name of ['memory', 'world_kind', 'feet_at', 'ground_at', 'top_at', 'bay_street_faces_local', 'bay_street_face_count', 'world_trim_edited']) Object.defineProperty(land, name, { value: c[name] })
      const list = listed(land), f = list.filter(f => f.room === 2 && frontTrade(f)).sort((a, b) => near(a) - near(b))[0]
      const fit = fitStreetFrontage({ id: 'f', name: '', category: 'front', front: f, x: f.x / 10, z: f.z / 10 }, land, () => hallHasRoom(f, list, []))
      assert.equal(fit.front.depth, DEEP_DEPTH, 'the grocer at the head of Clay is a hall')
      if (real) { const job = startFrontShell(fit, fit.front); let edit; while (!(edit = job.step(1e6))); writeCoreEdits(c, edit.words, -1, undefined, true) }
      const sheets = fit.front.panes.filter(p => p[4] === 0 && p[5] === 1 && p[2] < 14), W = fit.front.width
      const from = Math.min(...sheets.map(p => p[0])), to = Math.max(...sheets.map(p => p[1])), u = W / 2 - (from + to) / 2
      const a = degrees * Math.PI / 180, dir = [-f.nx * Math.cos(a) + f.nz * Math.sin(a), -f.nz * Math.cos(a) - f.nx * Math.sin(a)]
      const x = f.x + f.nz * u - dir[0] * 75, z = f.z - f.nx * u - dir[1] * 75, ground = c.ground_at(Math.floor(x), Math.floor(z))
      const id = lab.spawn(car, [Math.round(x), ground + 6, Math.round(z)]), yaw = -Math.atan2(dir[1], dir[0]), turn = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]
      lab.advance()
      c.living_place(id, x, ground + car.size[1] / 2 + 1, z, ...turn)
      for (let i = 0; i < 20; i++) lab.step(id, 0)
      c.living_place(id, x, lab.get(id).pos[1], z, ...turn)
      c.living_breaks(id, 1)
      const before = count(c, f)
      c.living_kick(id, dir[0] * mph * 4.4704, 0, dir[1] * mph * 4.4704)
      let within = -Infinity
      for (let i = 0; i < 360; i++) { const s = lab.step(id, i < 40 ? 0.6 : 0); within = Math.max(within, -((s.pos[0] - f.x) * f.nx + (s.pos[2] - f.z) * f.nz)) }
      // The piers: the wall's own cells at both ends of the window, over the height of a car.
      let pier = 0, stands = 0
      for (const lx of [from - 1.5, to + 1.5]) for (let y = 3; y < 24; y++) {
        const p = [Math.floor(f.x + f.nz * (W / 2 - lx) - f.nx * 0.5), f.ground + y, Math.floor(f.z - f.nx * (W / 2 - lx) - f.nz * 0.5)]
        if (before.has(((p[1] - f.ground + 10) * 200 + (p[0] - Math.floor(f.x) + 70)) * 200 + p[2] - Math.floor(f.z) + 45)) { pier++; stands += !!c.world_kind(...p) }
      }
      return { within, tail: within - car.size[0] / 2, ...lost(before, count(c, f), f), piers: stands / pier }
    }
    const told = []
    for (const [mph, degrees] of [[30, 0], [40, 0], [30, 12], [40, 12], [40, -12]]) {
      const real = crash(true, mph, degrees), what = `${mph} mph${degrees ? ` from ${Math.abs(degrees)} degrees on the ${degrees > 0 ? 'one' : 'other'} side` : ''}`
      told.push(`${what} ${(real.within / 10).toFixed(1)} m`)
      if (process.env.LIST) console.log(what, real)
      assert.ok(degrees < 0 ? real.within > 0 : real.tail > 0, `${what}: the car ends inside, and its middle got ${(real.within / 10).toFixed(1)} m past the glass`)
      assert.ok(real.shop > 800, `${what}: it breaks its way through (${real.shop} cells)`)
      assert.ok(real.piers > 0.6, `${what}: ${Math.round(real.piers * 100)}% of the piers stand`)
      const painted = real.over ? crash(false, mph, degrees) : { over: 0 }
      assert.ok(real.over <= painted.over, `${what}: ${real.over} cells upstairs fell, and ${painted.over} with the painted front`)
    }
    const painted = crash(false, 40, 0)
    assert.ok(painted.within < -15, 'the painted shop is a wall')
    console.log(`shop-front: a car through the grocer's window, its middle past the glass at ${told.join(', ')}; the painted one stops it ${(-painted.within / 10).toFixed(1)} m before`)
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
