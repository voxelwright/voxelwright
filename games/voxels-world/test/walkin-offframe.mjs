// Walk-in shops made off the frame (#958). A shop's room was made whole on the frame the street scan picked it:
// its angled shell walked a cell at a time (1.7 M cells, 11 to 23 ms), laid in the world, furnished and its signs
// painted, all at once, and for a car driving past as well as a person on foot: 53 to 103 ms frames in night
// chases. This drives the walk-in manager in Node over a mock street and counts the work each frame does.
//
//   node test/walkin-offframe.mjs
import assert from 'node:assert/strict'
import { createWalkInManager, buildWalkInShellEdit, fitBlueprintToWalkIn, fitWalkInFootprint } from '../../../engine/page/walkin-interiors.ts'
import { synthesizeInteriorBlueprint } from '../../../engine/page/interior-blueprint.ts'
import { getInteriorModuleKit } from '../../../engine/page/interior-modules.ts'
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

// Delivery GPS and the Route tab follow a pickup to the door that was measured for it.
{
  const { createDeliveryEngine } = await import('../places/sf/delivery.ts')
  const pin = { n: 'Corner', c: 'cafe', t: '', s: 0, x: 0, z: 0, nx: 1, nz: 0, w: 6 }
  const payload = { shops: [pin], styles: [] }
  let gpsZ, placement
  const map = { setWaypoints(stops) { gpsZ = stops.map(s => s.z) } }
  const player = { x: 1.6, z: 4.5, y: 0, yaw: 0, onFoot: true, driving: false }
  const engine = createDeliveryEngine({
    land: { ground_at: () => 0, feet_at: () => 0, world_kind: () => 4, top_at: () => 4 },
    alive: { things: [], riding: null, struck: [], telemetry: { kmh: 0 }, where: () => null },
    hud: { cue() {}, notice() {} },
    pieces: { add: () => ({ destroy() {} }) },
    phone: { setStatusChip() {} }, sound: () => null,
    walkIn: { frame() {}, setTask() {}, placementFor: id => id === 'known' ? placement : undefined },
    places: () => payload, player: () => player, engaged: () => true, map: () => map, street: () => null, hour: () => 12,
  })
  for (const [id, store, kind] of [['food', 'known', 'pickup'], ['goods', 'known', 'shop'], ['unknown', 'unknown', 'pickup']]) {
    engine.activeOrders.push({ id, store: { ...pin, id: store }, status: 'accepted', dropoff: { x: 300, z: 0, curbVerified: true } })
    engine.routeStops.push({ id, orderId: id, kind, x: 0, z: 0 }, { id: id + '-drop', orderId: id, kind: 'dropoff', x: 300, z: 0 })
  }
  const at = () => engine.routeStops.map(s => s.z)
  engine.frame(0.05, 0)
  assert.deepEqual(at(), [0, 0, 0, 0, 0, 0], 'an unmeasured shop keeps its pin')
  placement = { doorX: 0, doorZ: 4.5 }
  engine.frame(0.05, 0.05)
  assert.deepEqual(at(), [4.5, 0, 4.5, 0, 0, 0], 'both kinds of pickup move to the measured door')
  assert.deepEqual(gpsZ, at(), 'and the map with them')
  engine.offers.push({ ...engine.activeOrders[0], id: 'next', chat: [], etaSeconds: 300 })
  assert.ok(engine.acceptOffer('next'))
  assert.equal(gpsZ.at(-2), 4.5, 'an accepted pickup starts at the known door')
  check(!('enterStore' in engine), 'delivery only offers physical walk-in entry')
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
