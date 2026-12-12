// Walk-in shops made off the frame (#958). A shop's room was made whole on the frame the street scan picked it:
// its angled shell walked a cell at a time (1.7 M cells, 11 to 23 ms), laid in the world, furnished and its signs
// painted, all at once, and for a car driving past as well as a person on foot: 53 to 103 ms frames in night
// chases. This drives the walk-in manager in Node over a mock street and counts the work each frame does.
//
//   node test/walkin-offframe.mjs
import { createWalkInManager, buildWalkInShellEdit, fitBlueprintToWalkIn, fitWalkInFootprint } from '../page/walkin-interiors.ts'
import { synthesizeInteriorBlueprint } from '../page/interiors.ts'
import { dressWindow, getInteriorModuleKit } from '../page/interior-modules.ts'
import * as walkIn from '../page/walkin-interiors.ts'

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

// #1443. Only the visible grocer gets stock. On foot, keep the exact same
// shell, including any holes left by the player while the furniture was cold.
{
  const edits = []
  const manager = createWalkInManager({ ...options, shopWindows: true, lay: e => edits.push(e) - 1 })
  const store = shops[1], at = { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz) }
  const drive = yaw => manager.frame(1 / 60, { ...at, yaw, onFoot: false, driving: true }, shops)
  for (let f = 0; f < 60; f++) drive(at.yaw + Math.PI)
  check(!edits.length, 'a window behind the driver does no work')
  for (let f = 0; f < 60; f++) drive(at.yaw)
  const fit = manager.placementFor(store.id)
  const bp = fit && fitBlueprintToWalkIn(synthesizeInteriorBlueprint(store, 2), fit)
  const stock = bp && buildWalkInShellEdit(bp, fit, true)
  check(edits.length === 1 && stock && stock.words.length === edits[0].words.length &&
    stock.words.every((w, i) => w === edits[0].words[i]) && stock.words.length !== buildWalkInShellEdit(bp, fit).words.length,
    'the driver sees one complete, stocked shell')
  // Palette entry 248 alone belongs to every unlit residential window.
  const sash = 11 | (248 << 8)
  check(stock.words.includes(sash | 128) && !stock.words.includes(sash),
    'clear display panes are distinguishable from ordinary unlit windows')
  check(!piecesAdded && !manager.isWalkInReady(store.id), 'no furniture staged for the driver')
  for (let f = 0; f < 90 && !manager.isWalkInReady(store.id); f++) {
    manager.frame(1 / 60, { ...at, onFoot: true, driving: false }, [store])
  }
  check(manager.isWalkInReady(store.id) && edits.length === 1, 'walking in furnishes the existing shell without replacing it')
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
  check(edits[1]?.original === 1 && edits[2]?.original === 1, 'successive recoveries include damage since first construction')
  manager.reset()
}

// A permanent fill can supersede every row before we return. The empty
// recovery has no live sequence, but must finish once and allow furniture.
{
  const store = shops[1], at = { ...out(store, 8), y: 40.2, yaw: Math.atan2(-nx, nz) }
  let live = true, attempts = 0
  const manager = createWalkInManager({ ...options, shopWindows: true, shellRetained: () => live,
    lay(_edit, original) { attempts++; return original === undefined ? 1 : null } })
  for (let f = 0; f < 75; f++) manager.frame(1 / 60, { ...at, onFoot: false, driving: true }, [store])
  live = false
  for (let f = 0; f < 90; f++) manager.frame(1 / 60, { ...at, onFoot: true, driving: false }, [store])
  check(attempts === 2 && manager.isWalkInReady(store.id), 'a fully superseded room completes one empty recovery and stages furniture')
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

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nwalkin-offframe: ok')
