// Walk-in shops made off the frame (#958). A shop's room was made whole on the frame the street scan picked it:
// its angled shell walked a cell at a time (1.7 M cells, 11 to 23 ms), laid in the world, furnished and its signs
// painted, all at once, and for a car driving past as well as a person on foot: 53 to 103 ms frames in night
// chases. This drives the walk-in manager in Node over a mock street and counts the work each frame does.
//
//   node test/walkin-offframe.mjs
import { createWalkInManager, buildWalkInShellEdit, fitBlueprintToWalkIn, fitWalkInFootprint } from '../page/walkin-interiors.ts'
import { synthesizeInteriorBlueprint } from '../page/interiors.ts'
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
const walkin = createWalkInManager({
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
})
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

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nwalkin-offframe: ok')
