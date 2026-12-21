// Walk-in shops made off the frame (#958). A shop's room was made whole on the frame the street scan picked it:
// its angled shell walked a cell at a time (1.7 M cells, 11 to 23 ms), laid in the world, furnished and its signs
// painted, all at once, and for a car driving past as well as a person on foot: 53 to 103 ms frames in night
// chases. This drives the walk-in manager in Node over a mock street and counts the work each frame does.
//
//   node test/walkin-offframe.mjs
import assert from 'node:assert/strict'
import { createWalkInManager, buildWalkInShellEdit, fitBlueprintToWalkIn, fitWalkInFootprint } from '../../../engine/page/walkin-interiors.ts'
import { synthesizeInteriorBlueprint } from '../../../engine/page/interior-blueprint.ts'
import { dressWindow, getInteriorModuleKit } from '../../../engine/page/interior-modules.ts'
import { ball, boxes, rows } from '../../../engine/page/edits.ts'
import * as walkIn from '../../../engine/page/walkin-interiors.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// A mock GPU for the signs pass (as test/traversal-stutter.mjs): every sign painted is one copy into the atlas.
const pen = new Proxy({
  fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '', lineWidth: 1, globalAlpha: 1,
  measureText: (t) => ({ width: String(t).length * 8 }),
  createLinearGradient: () => ({ addColorStop() {} }),
}, {
  get(target, prop) { return prop in target ? target[prop] : () => {} },
})
const mockGlobals = () => {
  globalThis.OffscreenCanvas = class {
    constructor(w, h) { this.width = w; this.height = h }
    getContext(kind, opts) { return pen }
  }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  // The sign worker's stand-in (signs' words are painted off the page's thread since #997; test/sign-words.mjs runs
  // the real one): each picture asked for comes back a moment later, as the worker's does, to be copied into the atlas.
  globalThis.Worker = class {
    postMessage(ask) { setImmediate(() => this.onmessage?.({ data: { id: ask.id, bitmap: { width: ask.w, height: ask.h, close() {} } } })) }
    terminate() {}
  }
}
mockGlobals()
let paints = 0
const device = {
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({}),
  createSampler: () => ({}), createTexture: () => ({ createView: () => ({}), destroy() {} }),
  createBuffer: () => ({ destroy() {} }), createBindGroup: () => ({}),
  createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
  queue: { submit() {}, writeBuffer() {}, copyExternalImageToTexture() { paints++ } },
}

// A street of two angled shops (35 degrees, like Market St), 20 m apart, in buildings 16 m wide and 15 m deep.
const ang = 35 * Math.PI / 180
const nx = Math.cos(ang), nz = Math.sin(ang)
const along = [-nz, nx]
const shops = [0, 1].map((i) => ({
  id: `shop-${i}`, name: i ? 'Columbus Grocer' : 'Market Slice', category: i ? 'grocery' : 'pizza', brandId: 'x',
  x: 100 + along[0] * 20 * i, z: 200 + along[1] * 20 * i, nx, nz, widthM: 9, heightM: 10,
}))
/** @param {number} cx @param {number} cy @param {number} cz */
const inBuilding = (cx, cy, cz) => cy >= 400 && cy <= 500 && shops.some((s) => {
  const dx = cx / 10 - s.x, dz = cz / 10 - s.z
  const across = dx * along[0] + dz * along[1], depth = -(dx * nx + dz * nz)
  return Math.abs(across) < 8 && depth > 0 && depth < 15
})
const land = { ground_at: () => 400, top_at: () => 7, world_kind: (cx, cy, cz) => (inBuilding(cx, cy, cz) ? 8 : 0) }

// One frame's work, counted from the outside: shells laid, furniture pieces added, signs painted, cells walked.
let laid = [], retained = true, piecesAdded = 0, packedBytes = 0
const livePieces = new Set()
const frame = { lays: 0, pieces: 0, paints: 0, bytes: 0 }
const options = {
  device, format: 'rgba16float',
  pieces: { add(born) {
    piecesAdded++
    packedBytes += (born.faces.length / 2) * 24
    const piece = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() { livePieces.delete(this) } }
    livePieces.add(piece)
    return piece
  } },
  hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
  input: { push: () => () => {} },
  land,
  lay: (edit) => { laid.push(edit); return laid.length - 1 },
  shellRetained: () => retained,
  blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
}
const walkin = createWalkInManager(options)
const tick = async (player, priority = null) => {
  const lays = laid.length, pieces = piecesAdded, painted = paints, bytes = packedBytes
  walkin.frame(1 / 60, player, shops, priority)
  walkin.prepareSigns({ size: [1280, 720] }, { eye: [0, 0, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }, [0, 1, 0], 1, 0)
  await new Promise((r) => setImmediate(r))
  frame.lays = laid.length - lays; frame.pieces = piecesAdded - pieces; frame.paints = paints - painted
  frame.cells = walkin.work?.().cells
  frame.bytes = packedBytes - bytes
}
const out = (s, m) => ({ x: s.x + nx * m, z: s.z + nz * m })

// Read emitted surfaces, since counting cells also counted stock buried in solid slate.
{
  const { faces } = getInteriorModuleKit().fridge_wall.born
  const rows = new Set()
  for (let i = 0; i < faces.length; i += 2) {
    const face = faces[i + 1], y = (faces[i] >> 10) & 1023
    if (((face >> 8) & 7) === 2 && ((face >> 16) & 15) === 9 && face >>> 24 >= 16) {
      for (const shelf of [0.33, 0.77, 1.21, 1.65]) if (y >= Math.round(shelf * 20) && y < (shelf + 0.4) * 20) rows.add(shelf)
    }
  }
  check(rows.size === 4, 'each cooler shelf has stock faces visible through the doors')
  const rack = []
  dressWindow(rack, shops[1].id, 34, 50)
  const span = y => {
    const xs = new Set()
    for (const [a, b, floor, top, , , kind] of rack) {
      if ((kind & 15) === 11 && y >= floor && y < top) for (let x = a; x < b; x++) xs.add(x)
    }
    return xs
  }
  const bodies = span(16), necks = span(18)
  check(necks.size >= 2 && [...necks].every(x => bodies.has(x - 1) && bodies.has(x) && bodies.has(x + 1)),
    'bottle necks rise between two shoulders')
  check(span(10).size !== bodies.size, 'the lower tier has a different stock silhouette')
}

// #1443. Read the actual writes, including air. A room carved and labelled
// "bay" or an upgrade that repaints a damaged shelf must fail this check.
function columns(edit) {
  const out = new Set(), w = edit.words
  for (let i = 2; i < w.length; i += w[0] === 5 ? 7 : 5) {
    const z = w[i + (w[0] === 5 ? 4 : 3)]
    for (let j = z; j < (w[0] === 5 ? w[i + 5] : z + 1); j++)
      for (let x = w[i]; x < w[i + 1]; x++) out.add(x + ',' + j)
  }
  return out
}
function depths(edit, fit) {
  const axis = !fit.nx || !fit.nz
  return [...columns(edit)].map(key => {
    const [x, z] = key.split(',').map(Number)
    const dx = axis ? x - Math.round(fit.doorX * 10) : x + 0.5 - fit.doorX * 10
    const dz = axis ? z - Math.round(fit.doorZ * 10) : z + 0.5 - fit.doorZ * 10
    return Math.floor(-dx * fit.nx - dz * fit.nz + 1e-8)
  })
}
{
  const edits = []
  let blueprints = 0
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e) - 1,
    blueprintFor: p => { blueprints++; return synthesizeInteriorBlueprint(p) } })
  const store = shops[1], at = { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz) }
  const drive = yaw => manager.frame(1 / 60, { ...at, yaw, onFoot: false, driving: true }, [store])
  for (let f = 0; f < 60; f++) drive(at.yaw + Math.PI)
  check(!edits.length, 'a window behind the driver does no work')
  for (let f = 0; f < 60; f++) drive(at.yaw)
  const fit = manager.placementFor(store.id)
  const stock = edits[0]
  const maxDepth = Math.max(...depths(stock, fit))
  check(edits.length === 1 && maxDepth === 11 && blueprints === 0,
    `only the shallow display reaches the driver (last cell ${maxDepth}, ${blueprints} full blueprints)`)
  const sash = 11 | (248 << 8)
  check(stock.words.includes(sash | 128) && !stock.words.includes(sash),
    'clear display panes are distinguishable from ordinary unlit windows')
  check(!piecesAdded && !manager.isWalkInReady(store.id), 'no furniture staged for the driver')
  for (let f = 0; f < 90 && !manager.isWalkInReady(store.id); f++) {
    manager.frame(1 / 60, { ...at, onFoot: true, driving: false }, [store])
  }
  const front = columns(stock)
  check(manager.isWalkInReady(store.id) && edits.length === 2 && Math.min(...depths(edits[1], fit)) === 12 &&
    [...columns(edits[1])].every(c => !front.has(c)), 'walking in extends the room without writing a single display column')
  manager.reset()
  piecesAdded = 0
}

// In the original close camera a pane hit also opened the room behind
// the doorway. Check this transition before looking at any changed pixels.
{
  const store = shops[1], edits = []
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e) })
  const approach = (distance, driving) => {
    const at = { ...out(store, distance), y: 41.6, yaw: Math.atan2(-nx, nz), onFoot: false, driving }
    for (let f = 0; f < 60; f++) manager.frame(1 / 60, at, [store])
  }
  approach(4, true)
  check(edits.length === 1 && manager.shopStats().rooms === 0, 'passing close by car only streams the bay')
  approach(4, false)
  check(edits.length === 2 && manager.shopStats().rooms === 1 && !piecesAdded && !manager.isWalkInReady(store.id),
    'a close view through the doorway opens the room before a hit, without furniture')
  manager.reset()
}

// The cold path must include non-enterable tenants, even when on foot
// with an active pickup. Only a breached walk-in may open from this far.
{
  const stores = [{ ...shops[0], category: 'florist' }, { ...shops[1], category: 'cafe' }]
  const edits = [], changes = []
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e),
    changes: { get editCount() { return changes.length }, editsSince: n => changes.slice(n) } })
  const at = { ...out(stores[0], 22), y: 40.2, yaw: Math.atan2(-nx, nz), onFoot: true, driving: false }
  let queued = false
  const events = []
  const advance = () => {
    for (let f = 0; f < 120; f++) {
      manager.frame(1 / 60, at, stores, stores[1])
      const stats = manager.shopStats()
      queued ||= stats.queued.length > 0
      events.push(...stats.events)
    }
  }
  advance()
  check(edits.length === 2 && !piecesAdded && stores.every(s => !manager.isWalkInReady(s.id)),
    'a florist and café have simultaneous bays with no full room for a distant pickup')
  const lights = () => {
    const lamps = []
    manager.lights({ addPoint() {}, addSpot: (...lamp) => lamps.push(lamp) })
    return JSON.stringify(lamps)
  }
  const before = lights()
  check(before !== '[]', 'the shallow displays have their own lights before furnishing')
  const early = manager.shopStats()
  check(early.visible.length === 2 && early.active.length === 2 && early.rooms === 0 && early.bays === 2 &&
    early.loads === 2 && queued && early.queued.length === 0 && early.active.every(s => s.tier === 'bay' && s.distanceM > 20),
    'the recorder sees both visible tenants, pending work and the two published bays')
  const hit = s => {
    const r = manager.placementFor(s.id)
    changes.push(ball(Math.floor(r.doorX * 10), r.floorYCells + 14, Math.floor(r.doorZ * 10), 1, 0))
    advance()
  }
  const upper = manager.placementFor(stores[1].id)
  changes.push(ball(Math.floor(upper.doorX * 10), upper.floorYCells + 76, Math.floor(upper.doorZ * 10), 1, 0))
  advance()
  check(edits.length === 2, 'an upper-storey hit does not open a room below')
  hit(stores[0])
  check(edits.length === 2 && !manager.isWalkInReady(stores[0].id), 'a non-enterable tenant stays shallow after a hit')
  hit(stores[1])
  check(edits.length === 3 && manager.isWalkInReady(stores[1].id), 'breaching the café opens its room before approach')
  check(lights() === before, 'a breach keeps display lights in place')
  const opened = manager.shopStats()
  check(opened.upgrades === 1 && opened.edits === 3 && opened.rooms === 1 && opened.bays === 2 &&
    opened.editBytes === edits.reduce((n, e) => n + e.words.byteLength, 0) && events.map(e => e.action).join() === 'load,load,upgrade',
    'each published edit contributes once to the correct tier and byte totals')
  Object.assign(at, out(stores[0], 85))
  advance()
  check(lights() === '[]', 'eviction retires the display lights')
  const far = manager.shopStats()
  check(far.active.length === 0 && far.unloads === 2 && far.timeMs >= early.timeMs && far.frame > opened.frame &&
    events.filter(e => e.action === 'unload').length === 2, 'the timeline records both evictions and releases the active set')
  manager.reset()
  check(!manager.shopStats().frame && !manager.shopStats().loads, 'a reset starts a new shop timeline')
  piecesAdded = 0
}

// A borrowed street survey and both optional queries follow the live Studio core.
{
  const { createCoreHandle } = await import('../places/sf/main/boot.ts')
  const { walkInLand } = await import('../places/sf/main/play-features.ts')
  const initial = { ...land, feet_at: () => 401, memory: new WebAssembly.Memory({ initial: 1 }),
    bay_street_faces_local: () => 0, bay_street_face_count: () => 0 }
  const handle = createCoreHandle(initial)
  const survey = walkInLand(handle.core, true)
  const memory = new WebAssembly.Memory({ initial: 2 })
  new Float32Array(memory.buffer, 65536)[9] = 17
  handle.swapInner({ ...initial, memory, bay_street_faces_local: () => 65536, bay_street_face_count: () => 1 })
  check(survey.memory === memory && new Float32Array(survey.memory.buffer, survey.bay_street_faces_local(0, 0),
    survey.bay_street_face_count() * 12)[9] === 17, 'a replacement street survey reads its own memory')
  handle.swapInner({ ...land, memory })
  check(!survey.bay_street_faces_local && !survey.bay_street_face_count, 'a rollback without a street survey disables both queries')
  handle.swapInner(initial)
  check(survey.bay_street_face_count?.() === 0 && !walkInLand(handle.core, false).feet_at,
    'restoring the survey re-enables Bay queries only in the Bay')
}

{
  const fit = { doorX: 2.25, doorZ: 0.25, nx: 0.6, nz: 0.8, widthM: 4, doorLocalX: 2,
    floorYCells: 400, heightM: 3, box: [-100, 400, -100, 100, 430, 100] }
  const cut = z => rows([2, 3, 410, z, 0], [2, 410, z, 3, 411, z + 1])
  check(!walkIn.breachesBay(fit, cut(2)) && walkIn.breachesBay(fit, cut(3)),
    'a rotated bay owns depth 11 and excludes the touching extension at depth 12')
}

for (const category of ['cafe', 'grocery']) {
  const store = { ...shops[1], category, x: 0, z: 0, nx: 0, nz: -1, widthM: 3.8, lot: { floorYCells: 400, depthM: 4 } }
  const edits = []
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e) })
  const tick = onFoot => manager.frame(1 / 60, { x: 0, z: -8, y: 40.2, yaw: Math.PI, onFoot, driving: !onFoot }, [store])
  for (let i = 0; i < 45; i++) tick(false)
  const fit = manager.placementFor(store.id)
  const w = edits[0]?.words
  const columns = (z, material) => {
    const xs = new Set()
    for (let i = 2; w && i < w.length; i += 5)
      if (w[i+2] === 416 && w[i+3] === z && (w[i+4] & 15) === material)
        for (let x = w[i]; x < w[i+1]; x++) xs.add(x)
    return xs
  }
  // At 1.6 m, look for the café lamp or the grocer’s glass bottles.
  const pane = columns(0, 11), stock = columns(4, category === 'cafe' ? 15 : 11)
  // The hinged leaf at the far jamb also contains glass. Only count
  // merchandise seen through the pane and verify all 19 entry columns.
  const door = Math.round(fit?.doorX * 10)
  let blocked = false
  for (let i = 2; w && i < w.length; i += 5)
    if (w[i] < door + 10 && w[i+1] > door - 9 && w[i+2] > 400 && w[i+2] < 424 &&
      w[i+3] >= 0 && w[i+3] < 12 && w[i+4]) blocked = true
  check(fit && !blocked && pane.size >= 4 && [...stock].filter(x => pane.has(x)).length >= 3,
    `a 3.2 m ${category} leaves a stocked pane beside the clear doorway`)
  tick(true)
  check(edits.length === 1 && manager.work().cells > 0, 'the extension is staged at 8 m on foot')
  for (let f = 0; f < 45; f++) tick(false)
  check(edits.length === 1 && !manager.shopStats().rooms && !manager.shopStats().queued.length, 'entering a vehicle cancels the staged extension before publication')
  manager.reset()
}

for (const lost of [1, 2]) {
  const store = shops[1], edits = []
  let retired = -1
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e),
    shellRetained: seq => seq !== retired })
  manager.ensureShop(store)
  check(manager.isWalkInReady(store.id), 'the entire room is present before pruning part ' + lost)
  const fit = manager.placementFor(store.id)
  const inside = depth => {
    const [x, , z] = walkIn.walkInLocalToWorld(fit, fit.doorLocalX, 1, depth)
    return manager.containsCellXZ(Math.round(x), Math.round(z))
  }
  check(inside(3), 'the extension suppresses ground cover before pruning ' + lost)
  retired = lost
  const stats = manager.shopStats()
  check(!stats.rooms && stats.bays === (lost === 2 ? 1 : 0) && !inside(3) && inside(0.5) === (lost === 2),
    'live telemetry and ground cover agree after losing part ' + lost)
  check(!manager.isWalkInReady(store.id), 'a retired part immediately suspends entry ' + lost)
  const tick = onFoot => manager.frame(1 / 60, { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz), onFoot, driving: !onFoot }, [store])
  tick(false)
  let lights = 0
  manager.lights({ addSpot() {}, addPoint() { lights++ } })
  check(!lights && !livePieces.size, 'an incomplete shop relinquishes room lights and fixtures ' + lost)
  for (let i = 0; i < 90; i++) tick(true)
  check(manager.isWalkInReady(store.id) && edits.length === 3, 'recovery replaces only the missing part ' + lost)
  manager.reset()
}
piecesAdded = 0

// The extension itself can push the oldest display over the hard cap.
{
  const store = shops[1], edits = []
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e),
    shellRetained: seq => edits.length < 2 || seq !== 1 })
  const opened = manager.ensureShop(store)
  const stats = manager.shopStats()
  check(!opened && !stats.rooms && !stats.upgrades && !stats.events.some(e => e.action === 'upgrade') &&
    stats.edits === 2 && !livePieces.size, 'an extension commit that prunes its own bay cannot publish a room')
  manager.ensureShop(store)
  check(manager.isWalkInReady(store.id) && manager.shopStats().upgrades === 1 && edits.length === 3,
    'the retained extension opens once after the missing front is restored')
  manager.reset()
}
piecesAdded = 0

// A covering edit keeps the bay present even when its cached source
// is gone. A lost mask must be rebuilt before deciding on a breach.
for (const survives of [false, true]) {
  const store = shops[1], changes = []
  let original, compared = 0, lays = 0
  const manager = createWalkInManager({ ...options, shopWindows: true,
    lay(edit, first, covers) {
      if (!lays++) { original = edit.words; covers.push(7); return null }
      return 8
    },
    changes: { get editCount() { return changes.length }, editsSince: n => changes.slice(n),
      walkInCutSurvives(bay) { if (bay.words.length) compared++; return survives } } })
  const drive = distance => {
    for (let f = 0; f < 70; f++) manager.frame(1 / 60,
      { ...out(store, distance), y: 40.2, yaw: Math.atan2(-nx, nz), onFoot: false, driving: true }, [store])
  }
  drive(24)
  const fit = manager.placementFor(store.id)
  drive(85)
  structuredClone(original, { transfer: [original.buffer] })
  changes.push(ball(Math.floor(fit.doorX * 10), 414, Math.floor(fit.doorZ * 10), 1, 0))
  drive(24)
  check(compared && manager.shopStats().rooms === Number(survives) && lays === 1 + Number(survives),
    'a retained cover without its cached mask checks the actual cut before opening (' + survives + ')')
  manager.reset()
}

// Axis-aligned shells snap the door plane to the nearest cell, even
// when the underlying directory point falls between cell boundaries.
{
  const store = { ...shops[0], x: 0, z: 0.06, nx: 0, nz: 1, lot: { floorYCells: 400, depthM: 9 } }
  const changes = [], edits = []
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e),
    land: { ...land, world_kind(x, y, z) {
      const w = edits[0]?.words
      for (let i = 2; w && i < w.length; i += 5)
        if (x >= w[i] && x < w[i+1] && w[i+2] === y && w[i+3] === z) return w[i+4]
      return 0
    } },
    changes: { get editCount() { return changes.length }, editsSince: n => changes.slice(n) } })
  const visit = (z = 20) => {
    for (let f = 0; f < 60; f++) manager.frame(1 / 60,
      { x: 0, z, y: 40.2, yaw: 0, onFoot: false, driving: true }, [store])
  }
  visit()
  const lamps = []
  manager.lights({ addPoint() {}, addSpot: (...at) => lamps.push(at) })
  check(lamps.length >= 2, 'both intact headers light the shelves on a rounded door plane')
  const cut = z => rows([18, 19, 416, z, 0], [18, 416, z, 19, 417, z+1])
  changes.push(cut(-11))
  visit()
  check(manager.shopStats().rooms === 0, 'a cut in the first extension row cannot breach a bay')
  changes.push(cut(-10))
  visit()
  check(manager.shopStats().rooms === 1, 'removing the final bay row is a breach')
  manager.reset()
}

// Delivery GPS and the Route tab follow a mixed frontage through a replacement survey.
{
  const { createDeliveryEngine } = await import('../places/sf/delivery.ts')
  const shop = { x: 0, z: 0, nx: 1, nz: 0, widthM: 6 }
  const pin = { n: 'Corner', c: 'cafe', t: '', s: 0, ...shop, w: 6 }
  const payload = { shops: [pin], styles: [] }
  const fit = { ...shop, doorX: 0, doorZ: 4.5, widthM: 2.9, sharedFront: true }
  let gps, gpsZ, tab, rejected = true, placement = fit
  const map = { setWaypoints(stops) { gps = stops.map(s => s.id); gpsZ = stops.map(s => s.z) } }
  const player = { x: 1.6, z: fit.doorZ, y: 0, yaw: 0, onFoot: true, driving: false }
  const engine = createDeliveryEngine({
    land: { ground_at: () => 0, feet_at: () => 0, world_kind: () => 4, top_at: () => 4 },
    alive: { things: [], riding: null, struck: [], telemetry: { kmh: 0 }, where: () => null },
    hud: { cue() { assert.fail('a display-only frontage must not offer entry') }, notice() {} },
    pieces: { add: () => ({ destroy() {} }) },
    phone: { setStatusChip() {} }, sound: () => null,
    walkIn: { shopWindows: true, frame() {},
      isResurveying: id => id === 'blocked' && !placement,
      isDoorRejected: id => rejected && id === 'blocked', placementFor: id => rejected || id === 'unknown' ? undefined : placement },
    places: () => payload, player: () => player, engaged: () => true, map: () => map, street: () => null, hour: () => 12,
  })
  for (const [id, kind] of [['food', 'pickup'], ['goods', 'shop'], ['unknown', 'pickup']]) {
    const store = { ...pin, id: id === 'unknown' ? id : 'blocked' }
    engine.activeOrders.push({ id, store, status: 'accepted', dropoff: { x: 300, z: 0, curbVerified: true } })
    engine.routeStops.push({ id, orderId: id, kind, x: 0, z: 0 }, { id: id + '-drop', orderId: id, kind: 'dropoff', x: 300, z: 0 })
  }
  engine.subscribe(() => { tab = engine.routeStops.map(s => s.id) })
  engine.frame(0.05, 0)
  assert.deepEqual(engine.routeStops.map(s => s.id), ['food-drop', 'goods-drop', 'unknown', 'unknown-drop'],
    'a rejected entrance must leave the route without dropping unmeasured stops')
  assert.deepEqual(gps, engine.routeStops.map(s => s.id), 'the map must lose the same rejected stops')
  assert.deepEqual(tab, gps, 'the Route tab must refresh its indices after withdrawing a pickup')
  rejected = false
  engine.frame(0.05, 0.05)
  assert.deepEqual(tab, ['food', 'food-drop', 'goods', 'goods-drop', 'unknown', 'unknown-drop'],
    'the replacement survey restores a valid pickup before its dropoff')
  assert.deepEqual(gps, tab, 'GPS and Route agree after restoring pickups')
  assert.equal(engine.routeStops[0].z, fit.doorZ)
  engine.offers.push({ ...engine.activeOrders[0], id: 'next', chat: [], etaSeconds: 300 })
  assert.ok(engine.acceptOffer('next'))
  assert.equal(gpsZ.at(-2), fit.doorZ, 'an accepted pickup must use the known fit on its first map update')
  // A pending support check can hold the replacement survey across frames.
  // Sample both the live stops and the coordinates published to the map.
  const pickupPositions = () => [0, 2].flatMap(i => [engine.routeStops[i].z, gpsZ[i]])
  const pending = []
  placement = undefined
  for (let i = 2; i < 8; i++) {
    engine.frame(0.05, i * 0.05)
    pending.push(pickupPositions())
  }
  assert.deepEqual(pending, Array(6).fill(Array(4).fill(fit.doorZ)), 'a pending survey routed pickups back to the home')
  engine.cancelOrder('next')
  engine.offers.push({ ...engine.activeOrders[0], id: 'during', chat: [], etaSeconds: 300 })
  assert.ok(engine.acceptOffer('during'))
  assert.ok(!gps.includes('stop:pick:during') && gps.includes('stop:drop:during'), 'new orders must wait for the replacement survey')
  placement = { ...fit, doorZ: 6.25 }
  engine.frame(0.05, 0.4)
  assert.equal(gpsZ.at(-2), placement.doorZ, 'an order accepted during the survey must rejoin at the new door')
  assert.deepEqual(pickupPositions(), Array(4).fill(placement.doorZ), 'a replacement fit must move both pickups')
  check(!('enterStore' in engine), 'delivery only offers physical walk-in entry')
}

// A residential doorway with no alternative opening cannot be used
// as a storefront. A safe gap can have a lower roof and a kerb.
for (const gap of [false, true]) {
  const store = { ...shops[1], x: 0, z: 0, nx: 0, nz: -1 }
  const memory = new WebAssembly.Memory({ initial: 1 })
  const records = new Float32Array(memory.buffer)
  records.set([0,400,0,gap ? 16 : 200,0,-1,0,0,0,17,0,0])
  if (gap) records.set([43,404,0,31,0,-1,0,0,0,0,0,0], 12)
  const terrain = { ...land, memory, bay_street_faces_local: () => 0, bay_street_face_count: () => gap ? 2 : 1,
    ground_at: x => x >= 25 ? 404 : 400,
    feet_at: (x, z) => z < 0 ? (x >= 25 ? 405 : 401) : (x >= 25 ? 436 : 455) }
  const edits = []
  const manager = createWalkInManager({ ...options, shopWindows: true, land: terrain, lay: e => edits.push(e) })
  for (let f = 0; f < 60; f++) manager.frame(1 / 60,
    { x: 0, z: -20, y: 40.2, yaw: Math.PI, onFoot: false, driving: true }, [store])
  const fit = manager.placementFor(store.id)
  if (gap) check(fit?.sharedFront && fit.floorYCells === 404 && fit.heightM === 3,
    'a relocated shop fits beneath the roof over the higher pavement')
  else check(!edits.length && !fit && manager.isDoorRejected(store.id),
    'the residential entrance remains reserved')
  manager.reset()
}

// A shallow roof forces the compact fallback. Replacing the surveying
// core must invalidate both negative and positive decisions, including
// the generated rows, but keep older damage for the next recovery.
{
  const { createCoreHandle } = await import('../places/sf/main/boot.ts')
  const store = { ...shops[1], x: 0, z: 0, nx: 0, nz: -1 }
  const terrain = { ...land, memory: new WebAssembly.Memory({ initial: 1 }),
    feet_at: (x, z) => z >= 0 && z < 20 ? 440 : 401,
    bay_street_faces_local: () => 0, bay_street_face_count: () => 1 }
  new Float32Array(terrain.memory.buffer).set([0,400,0,200,0,-1,0,0,0,17,0,0])
  check(fitWalkInFootprint(store, terrain)?.compact, 'the shallow roof takes the compact fallback')
  const handle = createCoreHandle(terrain)
  const edits = [], retired = []
  let pending = true
  const manager = createWalkInManager({ ...options, land: handle.core, shopWindows: true,
    retire: seqs => { if (pending) return false; retired.push(...seqs); return true }, lay: e => edits.push(e) })
  const drive = () => {
    for (let f = 0; f < 60; f++) manager.frame(1 / 60,
      { x: 0, z: -20, y: 40.2, yaw: Math.PI, onFoot: false, driving: true }, [store])
  }
  drive()
  check(!edits.length && manager.isDoorRejected(store.id), 'compact food shops preserve residential portals')
  handle.swapInner({ ...land, feet_at: terrain.feet_at, memory: new WebAssembly.Memory({ initial: 1 }) })
  drive()
  check(edits.length === 1 && !manager.isDoorRejected(store.id) && manager.placementFor(store.id)?.compact,
    'a Studio rollback drops the previous rejection and fits a new bay')
  // A garage can face the cross street rather than the shop's normal.
  new Float32Array(terrain.memory.buffer).set([0,400,0,28,1,0,0,0,0,25,0,0])
  handle.swapInner(terrain)
  check(!manager.shopStats().bays, 'old cells are unavailable immediately on replacement')
  drive()
  check(!manager.placementFor(store.id) && !retired.length && !manager.shopStats().bays,
    'a new survey withdraws stale decisions while waiting for a support check')
  check(manager.isResurveying?.(store.id) && !manager.isResurveying('unseen'),
    'only previously measured shops wait for a replacement decision on acceptance')
  pending = false
  drive()
  check(retired.join() === '1' && manager.isDoorRejected(store.id) && edits.length === 1,
    'after support work the old shell retires and the replacement protects the door')
  check(!manager.isResurveying?.(store.id), 'the rejection ends the pending survey')
  manager.reset()
}

// A bay can lose a covering row on the very commit that would publish it.
{
  const store = shops[1], retired = []
  const terrain = { ...land, memory: new WebAssembly.Memory({ initial: 1 }) }
  const manager = createWalkInManager({ ...options, land: terrain, shopWindows: true,
    lay(_, __, covers) { covers.push(6); return 7 }, shellRetained: seq => seq === 7,
    retire: seqs => { retired.push(...seqs); return true } })
  manager.ensureShop(store)
  check(!manager.shopStats().bays && manager.shopStats().edits === 1, 'the committed bay lost its cover before publication')
  terrain.memory = new WebAssembly.Memory({ initial: 1 })
  manager.frame(1 / 60, { ...out(store, 85), y: 40.2, yaw: 0, onFoot: false, driving: true }, [])
  check(retired.join() === '7', 'the replacement core retires an unpublished bay')
  manager.reset()
}

// A car can cut the glass with a row, without an accompanying blast.
for (const mode of ['transient row', 'box', 'before load', 'staging']) {
  const store = shops[1], changes = [], retired = new Set()
  let laid = 0
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: () => ++laid,
    shellRetained: n => !retired.has(n),
    changes: { get editCount() { return changes.length }, editsSince: n => changes.slice(n) } })
  const tick = (onFoot = false) => manager.frame(1 / 60, {
    ...out(store, 21), y: 40.2, yaw: Math.atan2(-nx, nz), onFoot, driving: !onFoot,
  }, [store])
  const fit = fitWalkInFootprint(store, land)
  const x = Math.floor(fit.doorX * 10), z = Math.floor(fit.doorZ * 10), y = fit.floorYCells + 14
  const box = [x, y, z, x + 1, y + 1, z + 1]
  if (mode !== 'before load') for (let f = 0; f < 75; f++) tick()
  changes.push(rows([x, x + 1, y, z, 8], box))
  for (let f = 0; f < 45; f++) tick()
  check(!manager.shopStats().rooms, 'solid repairs do not open an extension (' + mode + ')')
  if (mode === 'before load') manager.reset()
  changes.push(mode === 'transient row' ? { ...rows([x, x + 1, y, z, 0], box), transient: { id: 1 } }
    : mode === 'box' ? boxes(Int32Array.of(x, x + 1, y, y + 1, z, z + 1, 0), box)
    : ball(x, y, z, 1, 0))
  if (mode === 'before load') manager.reset()
  if (mode === 'staging') {
    for (let f = 0; f < 75 && !livePieces.size; f++) tick(true)
    check(livePieces.size > 0 && !manager.isWalkInReady(store.id), 'pieces staged before pruning')
    retired.add(2)
  }
  for (let f = 0; f < 75; f++) tick()
  check(manager.shopStats().rooms === 1 && livePieces.size === 0 && !manager.isWalkInReady(store.id),
    'a driving breach opens the shell without leaving hidden furniture (' + mode + ')')
  manager.reset()
  piecesAdded = 0
}

// A live edit owns every original row. Re-publishing costs no write,
// but the returning driver still sees the room through the surviving cut.
{
  const store = shops[1], fit = fitWalkInFootprint(store, land)
  const cut = ball(Math.floor(fit.doorX * 10), fit.floorYCells + 14, Math.floor(fit.doorZ * 10), 1, 0)
  const manager = createWalkInManager({ ...options, shopWindows: true, lay(_edit, _first, covers) {
    covers.push(1)
    return null
  }, changes: { editCount: 1, editsSince: n => n ? [] : [cut] } })
  const visit = distance => {
    for (let f = 0; f < 60; f++) manager.frame(1 / 60, { ...out(store, distance),
      y: 40.2, yaw: Math.atan2(-nx, nz), onFoot: false, driving: true }, [store])
  }
  visit(20)
  visit(80)
  visit(20)
  const stats = manager.shopStats()
  check(stats.rooms === 1 && stats.edits === 0 && stats.upgrades === 2, 'a fully covered bay retains the breach across visits')
  visit(80)
  manager.ensureShop(store)
  check(manager.shopStats().upgrades === 3, 'direct entry republishes a fully covered bay before the room')
  manager.reset()
  piecesAdded = 0
}

// Retiring an angled shell can detach the same words the manager cached.
// On each return the fitted doorway is visible while the map pin is behind us.
{
  const store = { ...shops[1] }, at = { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz), onFoot: false, driving: true }
  const edits = []
  let live = false
  const manager = createWalkInManager({ ...options, shopWindows: true, shellRetained: () => live,
    lay(edit, original) { live = true; return edits.push({ edit, original }) } })
  const drive = () => { for (let f = 0; f < 75; f++) manager.frame(1 / 60, at, [store]) }
  drive()
  const first = edits[0].edit.words
  const size = first.length
  structuredClone(first, { transfer: [first.buffer] })
  live = false
  store.x = at.x + nx
  store.z = at.z + nz
  drive()
  check(edits.length === 2, 'a visible measured door wins over its off-camera pin')
  check(edits[1]?.edit.words.length === size, 'a detached shell is rebuilt before publication')
  live = false
  drive()
  check(edits[1]?.original === 0 && edits[2]?.original === 0, 'successive recoveries include damage even before first construction')
  manager.reset()
}

// A permanent fill can supersede every row before we return. The empty
// recovery has no live sequence, but must finish once and allow furniture.
{
  const store = shops[1], at = { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz) }
  let live = true, attempts = 0, covered = 0
  const manager = createWalkInManager({ ...options, shopWindows: true, shellRetained: seq => seq !== 1 || live,
    lay(_edit, original) {
      attempts++
      if (original === undefined) return attempts
      covered++
      return null
    } })
  for (let f = 0; f < 75; f++) manager.frame(1 / 60, { ...at, onFoot: false, driving: true }, [store])
  live = false
  for (let f = 0; f < 90; f++) manager.frame(1 / 60, { ...at, onFoot: true, driving: false }, [store])
  check(attempts === 3 && covered === 1 && manager.isWalkInReady(store.id), 'a superseded bay completes one empty recovery before extending and staging furniture')
  manager.reset()
  piecesAdded = 0
}

// A covering row can have a shorter lifetime than a permanent ball.
{
  const store = shops[1], at = { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz), onFoot: false, driving: true }
  const live = new Set([1, 2, 3])
  let attempts = 0
  const manager = createWalkInManager({ ...options, shopWindows: true, shellRetained: seq => live.has(seq),
    lay(_edit, original, covers) {
      attempts++
      if (original === undefined) return 1
      if (live.has(2)) { covers?.push(2); return null }
      return 3
    } })
  const drive = () => { for (let f = 0; f < 75; f++) manager.frame(1 / 60, at, [store]) }
  drive()
  live.delete(1)
  drive()
  check(attempts === 2, 'a live cover prevents redundant recovery')
  live.delete(2)
  drive()
  check(attempts === 3, 'retiring the last covering row must retry room recovery once')
  manager.reset()
}

// 1. A car driving past both shops at 15 m/s, from a standing start beside the first: no room is made.
{
  const from = out(shops[0], 4)
  for (let f = 0; f < 240; f++) {
    const t = f / 60
    await tick({ x: from.x + along[0] * 15 * t, y: 40.2, z: from.z + along[1] * 15 * t, yaw: 0, onFoot: false, driving: true })
  }
  check(laid.length === 0 && piecesAdded === 0, `a car driving past lays no shell and adds no furniture (${laid.length} shells, ${piecesAdded} pieces)`)
}

// 2. On foot at the first shop's door: the room is made over frames, no frame walking more than its budget of cells,
// laying a shell and furnishing on the same frame, or painting more than one sign.
let worstCells = 0, worstPaints = 0, layAndFurnish = 0, framesToReady = -1, cellsSeen = 0
let worstFurnitureBytes = 0, worstFurniturePieces = 0
const paintsBefore2 = paints
{
  const at = out(shops[0], 3)
  for (let f = 0; f < 120; f++) {
    await tick({ x: at.x, y: 40.2, z: at.z, yaw: 0, onFoot: true, driving: false })
    if (typeof frame.cells === 'number') { worstCells = Math.max(worstCells, frame.cells); cellsSeen += frame.cells }
    worstPaints = Math.max(worstPaints, frame.paints)
    worstFurnitureBytes = Math.max(worstFurnitureBytes, frame.bytes)
    worstFurniturePieces = Math.max(worstFurniturePieces, frame.pieces)
    if (frame.lays && frame.pieces) layAndFurnish++
    if (framesToReady < 0 && walkin.isWalkInReady(shops[0].id)) framesToReady = f
  }
}
const fit = fitWalkInFootprint(shops[0], land, shops)
const shellCells = fit ? (fit.box[3] - fit.box[0]) * (fit.box[5] - fit.box[2]) * (fit.box[4] - fit.box[1] + 1) : 0
const budget = walkIn.SHELL_CELLS_PER_FRAME
const layer = fit ? (fit.box[3] - fit.box[0]) * (fit.box[5] - fit.box[2]) : 0
check(!!fit && fit.nx !== 0 && fit.nz !== 0, `the first shop fits an angled room (${fit ? `${fit.widthM.toFixed(1)} x ${fit.depthM.toFixed(1)} m, ${(shellCells / 1e6).toFixed(2)} M cells` : 'none'})`)
check(framesToReady >= 0 && framesToReady <= 45, `on foot at its door it is ready within 45 frames (${framesToReady})`)
const whole = fit ? buildWalkInShellEdit(fitBlueprintToWalkIn(synthesizeInteriorBlueprint(shops[0], 2), fit), fit) : null
check(laid.length >= 1 && !!whole && laid[0].words.length === whole.words.length && laid[0].words.every((w, i) => w === whole.words[i]),
  `the shell laid is the shell built whole, word for word (${whole?.words.length ?? 0} words)`)
check(typeof budget === 'number' && cellsSeen > 0 && worstCells <= Math.max(budget, layer), `no frame walks more than ${budget} cells of a shell (worst ${worstCells}, ${cellsSeen} in all)`)
check(worstFurnitureBytes > 0 && worstFurnitureBytes <= 96 * 1024, `a cold room packs at most 96 KiB of furniture faces per frame (worst ${worstFurnitureBytes} B)`)
check(worstFurniturePieces <= 8, `a frame stages at most eight furniture modules (worst ${worstFurniturePieces})`)
check(layAndFurnish === 0, `no frame both lays a shell and furnishes the room (${layAndFurnish})`)
check(worstPaints <= 1, `no frame paints more than one sign (worst ${worstPaints})`)
const signsOf = (s) => { const f = fitWalkInFootprint(s, land, shops); return f ? fitBlueprintToWalkIn(synthesizeInteriorBlueprint(s, 2), f).signs.length : 0 }
const madeBoth = walkin.isWalkInReady(shops[0].id) && walkin.isWalkInReady(shops[1].id)
check(madeBoth && paints - paintsBefore2 === signsOf(shops[0]) + signsOf(shops[1]),
  `both rooms made, each sign is painted once, none again when the other room came (${paints - paintsBefore2} painted, ${signsOf(shops[0]) + signsOf(shops[1])} signs)`)

// 3. Walk to the second shop and on, then back: the first is let go, and made again without building its shell.
{
  const lays = laid.length
  const far = out(shops[1], 3)
  const farther = { x: far.x + along[0] * 60, z: far.z + along[1] * 60 }
  for (let f = 0; f < 60; f++) await tick({ x: farther.x, y: 40.2, z: farther.z, yaw: 0, onFoot: true, driving: false })
  check(!walkin.isWalkInReady(shops[0].id), 'walking 60 m on lets the first room go')
  retained = false // the world let its cells go too
  let walked = 0, ready = -1
  const at = out(shops[0], 3)
  for (let f = 0; f < 60; f++) {
    await tick({ x: at.x, y: 40.2, z: at.z, yaw: 0, onFoot: true, driving: false })
    walked += frame.cells ?? 0
    if (ready < 0 && walkin.isWalkInReady(shops[0].id)) ready = f
  }
  check(ready >= 0 && ready <= 25, `back at its door, the first room is ready within 25 frames, the next scan (${ready})`)
  check(walked === 0 && laid.length > lays, `and its shell is laid again from the one kept, walking no cells (${walked})`)
}

// 4. Leave partway through the furniture stage. No partial room becomes visible or survives cancellation.
{
  walkin.reset()
  const at = { ...out(shops[1], 3), y: 40.2, yaw: 0 }
  for (let f = 0; f < 45 && livePieces.size === 0; f++) await tick({ ...at, onFoot: true, driving: false })
  check(livePieces.size > 0 && [...livePieces].every(p => p.cell === 0) && !walkin.isWalkInReady(shops[1].id), 'staged furniture stays hidden until its shell and colliders can publish with it')
  await tick({ ...at, onFoot: false, driving: true })
  check(livePieces.size === 0 && !walkin.isWalkInReady(shops[1].id), 'entering the car drops hidden furniture on the very next frame')
  for (let f = 0; f < 60 && !walkin.isWalkInReady(shops[1].id); f++) await tick({ ...at, onFoot: false, driving: true }, shops[1])
  check(walkin.isWalkInReady(shops[1].id) && livePieces.size > 0 && [...livePieces].every(p => p.cell > 0), 'the active pickup still opens its complete room for a driver')
}

// 5. The world lets a retained shell go while its furniture is still staged: the room must not open without it.
{
  retained = true
  const onFoot = { y: 40.2, yaw: 0, onFoot: true, driving: false }
  const away = out(shops[1], 3)
  for (let f = 0; f < 60; f++) await tick({ ...onFoot, x: away.x + along[0] * 60, z: away.z + along[1] * 60 })
  const at = { ...onFoot, ...out(shops[1], 3) }
  const lays = laid.length, added = piecesAdded
  for (let f = 0; f < 45 && piecesAdded === added; f++) await tick(at)
  const staging = piecesAdded > added && !walkin.isWalkInReady(shops[1].id) && laid.length === lays
  retained = false
  for (let f = 0; f < 90 && !walkin.isWalkInReady(shops[1].id); f++) await tick(at)
  check(staging && walkin.isWalkInReady(shops[1].id) && laid.length > lays,
    `a shell let go during furniture staging is laid again before the room opens (staging ${staging}, ${laid.length - lays} laid)`)
}

// 6. Dense SF commercial block (#1298): approaching storefronts on foot along a busy street must carve and
// hydrate entrances well before the player gets close (never popping in from blank walls at ~5 m), while
// preserving #958's per-frame shell, furniture, and sign staging budgets.
{
  const denseShops = []
  // 7 shops spaced 8 m apart on the south sidewalk (facing -z onto the street), plus 2 across the street (facing +z)
  // and 2 back-of-block shops facing away onto the next street (facing +z behind the south row).
  for (let i = 0; i < 7; i++) {
    denseShops.push({
      id: `dense-s-${i}`, name: `Clement Cafe ${i}`, category: i % 3 === 0 ? 'coffee' : 'restaurant', brandId: 'x',
      x: 500 + i * 8, z: 300, nx: 0, nz: -1, widthM: 7.4, heightM: 10,
    })
  }
  for (let i = 0; i < 2; i++) {
    denseShops.push({
      id: `dense-n-${i}`, name: `North Market ${i}`, category: 'bakery', brandId: 'x',
      x: 516 + i * 16, z: 284, nx: 0, nz: 1, widthM: 7.4, heightM: 10,
    })
  }
  for (let i = 0; i < 2; i++) {
    denseShops.push({
      id: `dense-back-${i}`, name: `Alley Deli ${i}`, category: 'restaurant', brandId: 'x',
      x: 512 + i * 16, z: 314, nx: 0, nz: 1, widthM: 7.4, heightM: 10,
    })
  }
  const denseLand = {
    ground_at: () => 400,
    top_at: () => 7,
    world_kind: (cx, cy, cz) => {
      if (cy < 400 || cy > 500) return 0
      const xM = cx / 10, zM = cz / 10
      // South block building behind south shops (z in [300..314]), north block building behind north shops (z in [270..284]).
      if (xM >= 492 && xM <= 560 && ((zM > 300 && zM < 314) || (zM > 270 && zM < 284))) return 8
      return 0
    },
  }
  let denseLaid = 0, denseAdded = 0, denseBytes = 0, denseWorstCells = 0, denseWorstBytes = 0, denseWorstPieces = 0, denseWorstPaints = 0, denseLayAndFurnish = 0
  const denseMgr = createWalkInManager({
    device, format: 'rgba16float',
    pieces: { add(born) { denseAdded++; denseBytes += (born.faces.length / 2) * 24; return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
    input: { push: () => () => {} },
    land: denseLand,
    lay: () => denseLaid++,
    shellRetained: () => true,
    blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
  })
  const openDist = new Map()
  // Walk east along the south sidewalk (z = 296, yaw = +PI/2 -> forward = (+1, 0)) at jogging pace (3.5 m/s) from x = 440 to x = 570.
  const speed = 3.5
  const totalFrames = Math.ceil(((570 - 440) / speed) * 60)
  for (let f = 0; f < totalFrames; f++) {
    const px = 440 + (f / 60) * speed
    const pz = 296
    const l0 = denseLaid, p0 = denseAdded, b0 = denseBytes, pt0 = paints
    denseMgr.frame(1 / 60, { x: px, y: 40.2, z: pz, yaw: Math.PI / 2, onFoot: true, driving: false }, denseShops, null)
    denseMgr.prepareSigns({ size: [1280, 720] }, { eye: [px * 10, 418, pz * 10], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.6 }, [0, 1, 0], 1, 0)
    await new Promise((r) => setImmediate(r))
    const dLays = denseLaid - l0, dPieces = denseAdded - p0, dBytes = denseBytes - b0, dPaints = paints - pt0
    const dCells = denseMgr.work().cells
    denseWorstCells = Math.max(denseWorstCells, dCells)
    denseWorstBytes = Math.max(denseWorstBytes, dBytes)
    denseWorstPieces = Math.max(denseWorstPieces, dPieces)
    denseWorstPaints = Math.max(denseWorstPaints, dPaints)
    if (dLays && dPieces) denseLayAndFurnish++
    for (const s of denseShops) {
      if (!openDist.has(s.id) && denseMgr.isWalkInReady(s.id)) {
        openDist.set(s.id, Math.hypot(s.x - px, s.z - pz))
      }
    }
  }
  const streetFacing = denseShops.filter((s) => !s.id.startsWith('dense-back-'))
  const minOpen = Math.min(...streetFacing.map((s) => openDist.get(s.id) ?? 0))
  const unopened = streetFacing.filter((s) => !openDist.has(s.id)).map((s) => s.id)
  check(unopened.length === 0 && minOpen >= 25,
    `every visible storefront on a dense SF block opens >= 25 m ahead (min ${minOpen.toFixed(1)} m, unopened ${unopened.length})`)
  check(denseWorstCells <= walkIn.SHELL_CELLS_PER_FRAME && denseWorstBytes <= 96 * 1024 && denseWorstPieces <= 8 && denseLayAndFurnish === 0 && denseWorstPaints <= 1,
    `dense block streaming keeps #958 per-frame budgets (cells ${denseWorstCells}, bytes ${denseWorstBytes}, pieces ${denseWorstPieces}, lay+furnish ${denseLayAndFurnish}, paints ${denseWorstPaints})`)

  // Isolated storefront approach: opens well beyond the old 28 m stream radius so no blank-wall pop is seen.
  denseMgr.reset()
  const lone = [denseShops[0]]
  let loneOpenDist = 0
  for (let f = 0; f < 1000; f++) {
    const px = 440 + (f / 60) * speed
    const pz = 296
    denseMgr.frame(1 / 60, { x: px, y: 40.2, z: pz, yaw: Math.PI / 2, onFoot: true, driving: false }, lone, null)
    if (denseMgr.isWalkInReady(lone[0].id)) { loneOpenDist = Math.hypot(lone[0].x - px, lone[0].z - pz); break }
  }
  check(loneOpenDist >= 35, `isolated storefront opens >= 35 m ahead on approach (${loneOpenDist.toFixed(1)} m)`)

  // Dense angled street (35 deg, like Market St / Columbus Ave): every storefront opens >= 25 m ahead
  // while angled shell slicing stays within SHELL_CELLS_PER_FRAME and never combines lay + furnish.
  const angShops = [0, 1, 2, 3, 4].map((i) => ({
    id: `ang-${i}`, name: `Columbus Bistro ${i}`, category: i % 2 === 0 ? 'coffee' : 'pizza', brandId: 'x',
    x: 200 + along[0] * 12 * i, z: 400 + along[1] * 12 * i, nx, nz, widthM: 8.5, heightM: 10,
  }))
  const angLand = {
    ground_at: () => 400,
    top_at: () => 7,
    world_kind: (cx, cy, cz) => {
      if (cy < 400 || cy > 500) return 0
      const xM = cx / 10, zM = cz / 10
      const dx = xM - 200, dz = zM - 400
      const across = dx * along[0] + dz * along[1]
      const depth = -(dx * nx + dz * nz)
      return across > -8 && across < 58 && depth > 0 && depth < 15 ? 8 : 0
    },
  }
  let angLaid = 0, angAdded = 0, angBytes = 0, angWorstCells = 0, angWorstBytes = 0, angWorstPieces = 0, angLayAndFurnish = 0
  const angMgr = createWalkInManager({
    device, format: 'rgba16float',
    pieces: { add(born) { angAdded++; angBytes += (born.faces.length / 2) * 24; return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
    input: { push: () => () => {} },
    land: angLand,
    lay: () => angLaid++,
    shellRetained: () => true,
    blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
  })
  const angOpenDist = new Map()
  const walkYaw = Math.atan2(along[0], -along[1])
  for (let f = 0; f < Math.ceil((130 / speed) * 60); f++) {
    const s = -60 + (f / 60) * speed
    const px = 200 + along[0] * s + nx * 4
    const pz = 400 + along[1] * s + nz * 4
    const l0 = angLaid, p0 = angAdded, b0 = angBytes
    angMgr.frame(1 / 60, { x: px, y: 40.2, z: pz, yaw: walkYaw, onFoot: true, driving: false }, angShops, null)
    const dLays = angLaid - l0, dPieces = angAdded - p0, dBytes = angBytes - b0
    angWorstCells = Math.max(angWorstCells, angMgr.work().cells)
    angWorstBytes = Math.max(angWorstBytes, dBytes)
    angWorstPieces = Math.max(angWorstPieces, dPieces)
    if (dLays && dPieces) angLayAndFurnish++
    for (const sh of angShops) {
      if (!angOpenDist.has(sh.id) && angMgr.isWalkInReady(sh.id)) angOpenDist.set(sh.id, Math.hypot(sh.x - px, sh.z - pz))
    }
  }
  const angMinOpen = Math.min(...angShops.map((s) => angOpenDist.get(s.id) ?? 0))
  check(angOpenDist.size === angShops.length && angMinOpen >= 25,
    `angled dense street opens all storefronts >= 25 m ahead (min ${angMinOpen.toFixed(1)} m, ${angOpenDist.size}/${angShops.length})`)
  check(angWorstCells > 0 && angWorstCells <= walkIn.SHELL_CELLS_PER_FRAME && angWorstBytes <= 96 * 1024 && angWorstPieces <= 8 && angLayAndFurnish === 0,
    `angled dense street keeps #958 budgets (cells ${angWorstCells}, bytes ${angWorstBytes}, pieces ${angWorstPieces}, lay+furnish ${angLayAndFurnish})`)

  // Stepping out of a car near a storefront begins staging on the very first on-foot frame (no scan idle wait).
  denseMgr.reset()
  const curb = { x: denseShops[0].x, y: 40.2, z: denseShops[0].z - 4, yaw: Math.PI }
  denseMgr.frame(1 / 60, { ...curb, onFoot: false, driving: true }, lone, null)
  const beforeStep = denseAdded
  denseMgr.frame(1 / 60, { ...curb, onFoot: true, driving: false }, lone, null)
  denseMgr.frame(1 / 60, { ...curb, onFoot: true, driving: false }, lone, null)
  check(denseAdded > beforeStep, `stepping out of a car starts staging immediately without waiting for the scan timer (+${denseAdded - beforeStep} pieces in 2 frames)`)
}

// A neighbor behind the player outranks every farther storefront, however well that one is placed.
{
  const score = (x, z, sticky) => walkIn.shopPriority(x, z, 0, z > 0 ? -1 : 1, 0, 0, 1, 0, sticky, false)
  const neighbor = score(-10, 4, false)
  const farther = Math.min(score(12, 4, true), score(12, -4, true), score(18, 4, true), score(30, 4, true))
  check(neighbor < farther, `a neighbor behind outranks better-placed farther shops (${neighbor.toFixed(1)} < ${farther.toFixed(1)})`)
}

// Nearer shops whose ground is not in yet do not keep cancelling the one that can be made.
{
  const waiting = Array.from({ length: walkIn.MAX_HYDRATED }, (_, i) => ({ ...shops[0], id: `waiting-${i}`, x: shops[0].x + nx * 13, z: shops[0].z + nz * 13 }))
  const mgr = createWalkInManager({
    device, format: 'rgba16float',
    pieces: { add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
    input: { push: () => () => {} },
    land,
    lay: () => 0,
    shellRetained: () => true,
    terrainReady: (place) => !place.id.startsWith('waiting-'),
    blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
  })
  const at = out(shops[0], 20)
  for (let f = 0; f < 200 && !mgr.isWalkInReady(shops[0].id); f++) {
    mgr.frame(0.1, { x: at.x, y: 40.2, z: at.z, yaw: 0, onFoot: true, driving: false }, [...waiting, shops[0]], null)
  }
  check(mgr.isWalkInReady(shops[0].id), 'a room opens while higher-ranked shops still wait for their ground')
}

// #1705: never evict a hydrated shop whose carved interior physically contains the player even if onFoot briefly toggles off.
{
  const occupied = shops[0]
  // Place MAX_HYDRATED competing shops strictly CLOSER to the player's deep-interior position (front of gaze)
  // than `occupied`'s own street door (which sits 9 m BEHIND the player), so `occupied` has the worst shopPriority
  // and IS the #1 eviction victim unless `playerInsideFit` protects it.
  const deepX = occupied.x - nx * 9, deepZ = occupied.z - nz * 9
  const others = Array.from({ length: walkIn.MAX_HYDRATED }, (_, i) => ({
    ...shops[1],
    id: `crowd-${i}`,
    x: deepX - nx * 1.5 + along[0] * (i - 1.5) * 0.4,
    z: deepZ - nz * 1.5 + along[1] * (i - 1.5) * 0.4,
  }))
  const crowdInBldg = (cx, cy, cz) => cy >= 400 && cy <= 500 && [occupied, ...others].some((s) => {
    const dx = cx / 10 - s.x, dz = cz / 10 - s.z
    const across = dx * along[0] + dz * along[1], depth = -(dx * nx + dz * nz)
    return Math.abs(across) < 8 && depth > 0 && depth < 15
  })
  const mgr = createWalkInManager({
    device, format: 'rgba16float',
    pieces: { add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
    input: { push: () => () => {} },
    land: { ground_at: () => 400, top_at: () => 7, world_kind: (cx, cy, cz) => (crowdInBldg(cx, cy, cz) ? 9 : 0) },
    lay: () => 0,
    shellRetained: () => true,
    blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
  })
  const fit = mgr.ensureShop(occupied)
  // Stand deep inside the occupied shop facing away from its door (toward `others`) while onFoot briefly flips false.
  const inside = {
    x: fit.doorX - fit.nx * Math.min(9, fit.depthM - 0.5),
    y: fit.floorYCells / 10 + 0.2,
    z: fit.doorZ - fit.nz * Math.min(9, fit.depthM - 0.5),
    yaw: Math.atan2(-fit.nx, fit.nz),
  }
  mgr.frame(0.25, { ...inside, onFoot: false, driving: false }, [occupied, ...others], null)
  for (const s of others) mgr.ensureShop(s)
  check(mgr.isWalkInReady(occupied.id), 'an occupied shop stays hydrated even when it has worst shopPriority and onFoot briefly toggles off')
}

// #2120: streamed walk-in shells wait for `shellReady(box)` so cold L0 sectors never get `lay` mutations.
{
  let ready = false
  let laidCount = 0
  let seq = 0
  const mgr = createWalkInManager({
    device, format: 'rgba16float',
    pieces: { add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
    input: { push: () => () => {} },
    land,
    lay: () => { laidCount++; return ++seq },
    shellRetained: () => true,
    shellReady: () => ready,
    blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
  })
  const at = out(shops[0], 10)
  for (let f = 0; f < 40; f++) {
    mgr.frame(0.1, { x: at.x, y: 40.2, z: at.z, yaw: 0, onFoot: true, driving: false }, [shops[0]], null)
  }
  check(laidCount === 0 && !mgr.isWalkInReady(shops[0].id), 'streamed walk-in shell does not lay while shellReady is false')
  ready = true
  for (let f = 0; f < 200 && !mgr.isWalkInReady(shops[0].id); f++) {
    mgr.frame(0.1, { x: at.x, y: 40.2, z: at.z, yaw: 0, onFoot: true, driving: false }, [shops[0]], null)
  }
  check(laidCount > 0 && mgr.isWalkInReady(shops[0].id), 'streamed walk-in shell lays and hydrates once shellReady turns true')
}

// #2120: if shellReady drops to false after furniture staging begins on a full hydration budget,
// cancel the job BEFORE evicting any existing hydrated shop.
{
  let ready = true
  let seq = 0
  let laidCount = 0
  const line = Array.from({ length: walkIn.MAX_HYDRATED + 1 }, (_, i) => ({
    ...shops[0],
    id: `evict-guard-${i}`,
    x: shops[0].x + along[0] * i * 5.5,
    z: shops[0].z + along[1] * i * 5.5,
  }))
  const lineInBldg = (cx, cy, cz) => cy >= 400 && cy <= 500 && line.some((s) => {
    const dx = cx / 10 - s.x, dz = cz / 10 - s.z
    const across = dx * along[0] + dz * along[1], depth = -(dx * nx + dz * nz)
    return Math.abs(across) < 2.6 && depth > 0 && depth < 15
  })
  const mgr = createWalkInManager({
    device, format: 'rgba16float',
    pieces: { add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    hud: { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) },
    input: { push: () => () => {} },
    land: { ground_at: () => 400, top_at: () => 7, world_kind: (cx, cy, cz) => (lineInBldg(cx, cy, cz) ? 8 : 0) },
    lay: () => { laidCount++; return ++seq },
    shellRetained: () => true,
    shellReady: () => ready,
    blueprintFor: (place, q) => synthesizeInteriorBlueprint(place, q),
  })
  // Hydrate MAX_HYDRATED shops via ensureShop so the hydration budget is full.
  for (let i = 0; i < walkIn.MAX_HYDRATED; i++) mgr.ensureShop(line[i])
  const newcomer = line[walkIn.MAX_HYDRATED]
  const laidBefore = laidCount
  // Stand right outside newcomer so it becomes the top-priority job and starts staging.
  const at = out(newcomer, 4)
  mgr.frame(0.25, { x: at.x, y: 40.2, z: at.z, yaw: Math.atan2(-nx, nz), onFoot: true, driving: false }, line, null)
  // Drop shellReady before newcomer can publish; advance several frames until cancellation runs.
  ready = false
  for (let f = 0; f < 40; f++) {
    mgr.frame(0.05, { x: at.x, y: 40.2, z: at.z, yaw: Math.atan2(-nx, nz), onFoot: true, driving: false }, line, null)
  }
  const stillReady = line.slice(0, walkIn.MAX_HYDRATED).filter((s) => mgr.isWalkInReady(s.id)).length
  check(
    stillReady === walkIn.MAX_HYDRATED && !mgr.isWalkInReady(newcomer.id) && laidCount === laidBefore,
    `cancelling a staged job when shellReady drops preserves all ${walkIn.MAX_HYDRATED} hydrated shops (stillReady=${stillReady}, laidDelta=${laidCount - laidBefore})`,
  )
}

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nwalkin-offframe: ok')
