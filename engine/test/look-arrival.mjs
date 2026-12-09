// A woken car's look arriving with the blows that waited for it (living.ts `wearSteps`, #958). In a traced night chase
// on a ROG Ally one look's arrival held the page's thread 11 to 64 ms in one task: its cells scanned for faces and glass,
// each part's look made, and every waiting blow replayed with its broken windows taken and the look made again, blow by
// blow. It is now made a slice a frame and worn whole on the last. This counts what each frame does (looks made, looks
// made again, cells scanned), never times, and holds the look worn in slices to the one worn first and struck after:
// the same cells, surface, glass, cracks, dents and shards. A car gone while its look is being made leaves nothing.
//
//   node test/look-arrival.mjs
import assert from 'node:assert/strict'

// (The page's living things read a little of the browser as they are made: enough of it to stand.)
const stubElement = () => ({ hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stubElement(), querySelectorAll: () => [], checkVisibility: () => true })
globalThis.document ??= { documentElement: stubElement(), head: stubElement(), body: stubElement(), createElement: stubElement, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window ??= globalThis
globalThis.addEventListener ??= () => {}
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { outsideAir } = await import('../page/car-sculpt.ts')
const { car, living, SCAN_CELLS } = await import('../page/living.ts')
const { thing: makeBorn } = await import('../page/fine.ts')
const { createToldScratch } = await import('../page/told.ts')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const same = (a, b) => a === b || (a && b && a.length === b.length && a.every((v, i) => v === b[i]))
const settle = () => new Promise((r) => setTimeout(r, 0))

/** A page's living things with every drawing and worker call counted: each look made, each made again, each shard. */
function page(arrivalMs) {
  const bodies = new Map(), made = [], refits = [], shards = [], airAsked = []
  let next = 40
  const fallback = makeBorn(new Uint16Array(1), [1, 1, 1])
  const sys = living({
    body: () => null, person: () => false, kind: () => 0, wake: () => {},
    send: (ask) => {
      if (!ask.spawn) return
      const id = next++, { size, low } = ask.spawn
      bodies.set(id, { pos: [low[0] + size[0] / 2, low[1] + size[1] / 2, low[2] + size[2] / 2], rot: [0, 0, 0, 1], cell: 1, destroy() {}, born: { low: [...low], com: [size[0] / 2, size[1] / 2, size[2] / 2], size } })
      const { told } = createToldScratch()
      told.born.push({ id, cells: 100, low, size, com: [size[0] / 2, size[1] / 2, size[2] / 2], faces: new Uint32Array(0) })
      queueMicrotask(() => sys.heard({ spawned: id }, told))
    },
    piece: (id) => bodies.get(id),
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: () => globalThis.document?.createElement('div'), cue: () => ({ remove() {} }), card() {}, notice() {} },
    look: (kinds, size) => {
      const piece = { born: { ...fallback, com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, kinds, size, destroyed: false, destroy() { piece.destroyed = true } }
      made.push(piece)
      return piece
    },
    refitLook: (piece, kinds, size, surface) => { refits.push({ piece, kinds: kinds.slice(), size: [...size], surface: surface?.slice() }) },
    outsideAir: (kinds, size) => { airAsked.push(kinds); return Promise.resolve().then(() => outsideAir(kinds, size)) },
    fx: { sparks() {}, crash() {}, smoke() {}, exhaust() {}, track() {}, shatterGlass: (at, strength) => shards.push([...at.map((v) => +v.toFixed(6)), +strength.toFixed(6)]) },
    ground: () => 0, made: () => [], pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    ...(arrivalMs === undefined ? {} : { arrivalMs }),
  })
  return { sys, bodies, made, refits, shards, airAsked }
}

// The page's own car: the sculpted coupe at 2.5 cm cells (630,000 of them), its wells carved as it is worn, with a baked
// surface of corner words over every seventh filled cell, as a look carries.
const template = car([0, 0, 0])
const fine = template.fine[0], kinds = fine.cells, [w, , d] = fine.size
const corners = []
for (let i = 0; i < kinds.length; i += 7) if (kinds[i]) { const x = i % w, r = (i - x) / w, z = r % d, y = (r - z) / d; corners.push((y * (d + 1) + z) * (w + 1) + x, i) }
const look = [{ ...fine, surface: Uint32Array.from(corners) }]
const making = (finePending) => ({ ...template, fine: finePending ? undefined : look, ...(finePending ? { finePending } : {}) })
// Blows on its windows, hard enough to break them (`glassCrack` over 0.72), at the body's own place: from the front,
// the back and one side, twice, and the other side once.
const blows = (b) => {
  const [x, y, z] = b.pos
  const each = [[[x + 20, y + 4, z], [1, 0, 0]], [[x - 20, y + 4, z], [-1, 0, 0]], [[x, y + 4, z + 8], [0, 0, 1]]]
  return [...each, ...each, [[x, y + 4, z - 8], [0, 0, -1]]]
}
const SPEED = 200

// Worn in slices: the same car, its cells late, struck while they come and while its look is being made.
const sliced = page(0)
let give
const A = await sliced.sys.spawn(making(new Promise((r) => (give = r))))
const hits = blows(sliced.bodies.get(A.id))
for (const [at, n] of hits.slice(0, 3)) sliced.sys.hit(A, at, n, SPEED)
give(look)
await settle()
check(sliced.made.length === 0 && sliced.sys.look(A).parts.length === 0 && sliced.sys.arrivals.pending === 1, 'its cells came: nothing is made or worn in that task, the look is to be made a slice a frame')
let frames = 0, mostMade = 0, mostRefits = 0, mostWork = 0
while (sliced.sys.arrivals.pending && frames < 10_000) {
  const m = sliced.made.length, r = sliced.refits.length
  sliced.sys.frame(1 / 60)
  frames++
  mostMade = Math.max(mostMade, sliced.made.length - m)
  mostRefits = Math.max(mostRefits, sliced.refits.length - r)
  mostWork = Math.max(mostWork, sliced.sys.arrivals.work)
  if (sliced.sys.arrivals.pending && sliced.sys.look(A).parts.length) break
  // Two more blows land while it is being made: they wait with the rest.
  if (frames === 5) for (const [at, n] of hits.slice(3)) sliced.sys.hit(A, at, n, SPEED)
  if (sliced.sys.arrivals.pending) assert.equal(sliced.sys.look(A).parts.length, 0)
  await settle()
}
// The one-task way: a car whose look is worn first, then struck by the same blows.
const first = page(undefined)
const B = await first.sys.spawn(making(null))
check(first.made.length === 1 && first.sys.look(B).parts.length === 1, 'without slices a look is worn in the task its cells came in (the one-task path)')
for (const [at, n] of blows(first.bodies.get(B.id))) first.sys.hit(B, at, n, SPEED)

const stat = sliced.sys.arrivals.worn.at(-1)
check(!sliced.sys.arrivals.pending && sliced.sys.look(A).parts.length === 1, `it is worn whole on its last slice, ${frames} frames on, and not drawn before (${stat?.dents} blows waited, ${stat?.windows} windows broken)`)
check(mostMade <= 1 && mostRefits <= 1, `no frame makes more than one part's look or makes one again (${mostMade}, ${mostRefits})`)
check(mostWork <= SCAN_CELLS + 1024, `no frame's slices scan more than ${SCAN_CELLS} cells and a row (${mostWork})`)
check(sliced.refits.length === 1, `its waiting blows' windows are taken in one remesh, not one each (${sliced.refits.length}, against ${first.refits.length} struck one by one)`)
check(sliced.airAsked.length >= 1, `its outside air, to find its windows, is asked of the worker (${sliced.airAsked.length})`)
check(stat?.windows >= 2, `the blows broke windows (${stat?.windows})`)

// The same look either way.
const want = first.refits.at(-1), got = sliced.refits.at(-1)
check(want && got && same(got.kinds, want.kinds) && same(got.size, want.size), `the same cells, cell for cell (${got?.kinds.filter((k) => (k & 15) === 11).length} glass left of ${kinds.filter((k) => (k & 15) === 11).length})`)
check(want && got && same(got.surface, want.surface), `the same surface, corner for corner (${got?.surface?.length / 2} corners)`)
const dentsOf = (sys, t) => { const s = sys.damage(t); return s && JSON.stringify({ ...s, revision: 0, dents: s.dents.map((x) => ({ ...x, center: [...x.center], dir: [...x.dir] })), glassCrack: [...s.glassCrack], cornerDamage: [...s.cornerDamage], cabin: [...s.cabin] }) }
check(dentsOf(sliced.sys, A) === dentsOf(first.sys, B) && sliced.sys.damage(A).revision === first.sys.damage(B).revision, 'the same dents and cracked glass')
check(JSON.stringify(sliced.sys.look(A).parts[0].cracks) === JSON.stringify(first.sys.look(B).parts[0].cracks), 'the same cracks on what glass is left')
const sorted = (x) => JSON.stringify([...x].sort((a, b) => a.join() < b.join() ? -1 : 1))
check(sliced.shards.length > 0 && sorted(sliced.shards) === sorted(first.shards), `the same shards thrown (${sliced.shards.length}), when it is worn`)

// A car gone while its look is being made leaves nothing: no look, no dents, its parts made so far let go.
const gone = page(0)
let giveC
const C = await gone.sys.spawn(making(new Promise((r) => (giveC = r))))
for (const [at, n] of blows(gone.bodies.get(C.id))) gone.sys.hit(C, at, n, SPEED)
giveC(look)
await settle()
for (let f = 0; f < 400 && gone.made.length === 0; f++) { gone.sys.frame(1 / 60); await settle() }
for (let f = 0; f < 8; f++) { gone.sys.frame(1 / 60); await settle() }
check(gone.made.length === 1 && gone.sys.arrivals.pending === 1, 'a car part way through its look')
gone.sys.vanish(C)
for (let f = 0; f < 50; f++) { gone.sys.frame(1 / 60); await settle() }
check(!gone.sys.arrivals.pending && gone.made.every((p) => p.destroyed) && gone.refits.length === 0 && gone.sys.damage(C) === null && gone.shards.length === 0, 'gone part way, it leaves no look, no dents, no shards, and its part made so far is let go')

if (failures.length) { console.error(`\nlook-arrival: ${failures.length} FAILED`); process.exit(1) }
console.log('\nlook-arrival: PASS')
