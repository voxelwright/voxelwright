// A woken car's look worn from its kit (look-kit.ts, living.ts `wear`, #958). In a traced night chase on a ROG Ally a
// look arriving held the page's thread 11 to 64 ms in one task: its cells scanned for exposed faces and glass, its
// outside air found (one Wasm call), its windows found, and every blow that waited replayed with its broken window
// taken and the look made again, blow by blow. The street's worker now makes a look's kit with its cells, ahead of any
// crash, and `wear` reads it. This counts what the page's thread does (whole scans of a look's cells, looks made again),
// never times, and holds the look worn from its kit, struck while it came, to the one main wore first and struck after:
// the same cells, surface, dents, cracks and shards. A car gone before its look comes leaves nothing.
//
//   node ../kits/test/look-arrival.mjs
import { createHash } from 'node:crypto'

// (The page's living things read a little of the browser as they are made: enough of it to stand.)
const stubElement = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stubElement(), querySelectorAll: () => [], checkVisibility: () => true })
globalThis.document ??= { documentElement: stubElement(), head: stubElement(), body: stubElement(), createElement: stubElement, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window ??= globalThis
globalThis.addEventListener ??= () => {}
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { living } = await import('../vehicles/living/controller.ts')
const { car } = await import('../../engine/page/living.ts')
const { thing: makeBorn } = await import('../../engine/page/fine.ts')
const { createToldScratch } = await import('../../engine/page/told.ts')
const { carveWheelWells } = await import('../../engine/page/wheel-carve.ts')
const { kitPacer, kitsWanted, lookWork, makeLookKit } = await import('../../engine/page/look-kit.ts')
const { fineCarLook } = await import('../../engine/test/fixtures/coupe-shell.ts')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const settle = () => new Promise((r) => setTimeout(r, 0))
const scans = () => lookWork.faces + lookWork.glass + lookWork.air + lookWork.panes

/** A page's living things with every drawing call counted: each look made, each made again, each shard. */
function page() {
  const bodies = new Map(), made = [], refits = [], shards = []
  let next = 40
  const fallback = makeBorn(new Uint16Array(1), [1, 1, 1])
  const sys = living({
    body: () => null, person: () => false, kind: () => 0, wake: () => {},
    send: (ask) => {
      if (!ask.spawn) return
      const id = next++, { size, low } = ask.spawn
      bodies.set(id, { pos: [low[0] + size[0] / 2, low[1] + size[1] / 2, low[2] + size[2] / 2], rot: [0, 0, 0, 1], cell: 1, destroy() {}, born: { low: [...low], com: [size[0] / 2, size[1] / 2, size[2] / 2], size, faces: new Uint32Array(0) } })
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
    fx: { sparks() {}, crash() {}, smoke() {}, exhaust() {}, track() {}, shatterGlass: (at, strength) => shards.push([...at.map((v) => +v.toFixed(6)), +strength.toFixed(6)]) },
    ground: () => 0, made: () => [], pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
  })
  return { sys, bodies, made, refits, shards }
}

// The page's own car wearing the frozen 2.5 cm coupe fixture (engine/test/fixtures/coupe-shell.ts, 630,000 cells: car()
// itself has no fine look since #2239), with a baked surface of corner words over every seventh filled cell, as a look
// carries.
const template = car([0, 0, 0])
const fine = fineCarLook(), kinds = fine.cells, [w, , d] = fine.size
const corners = []
for (let i = 0; i < kinds.length; i += 7) if (kinds[i]) { const x = i % w, r = (i - x) / w, z = r % d, y = (r - z) / d; corners.push((y * (d + 1) + z) * (w + 1) + x, i) }
const surface = Uint32Array.from(corners)
const look = [{ ...fine, surface }]
// The same look as the street's worker hands it over (streetfaces.ts, `cells` with `carve` and `kit`): carved for its
// wheels there, with its kit made from the carved cells.
const carved = carveWheelWells(kinds, fine.size, fine.per, fine.low, template.motor, template.size, surface, { cache: false })
const kitted = [{ ...fine, cells: carved.kinds, surface: carved.surface, wheelProfile: carved.profile, kit: makeLookKit(carved.kinds, fine.size, fine.per, template.motor.front & 3, true) }]
const making = (finePending, fineNow = look) => ({ ...template, fine: finePending ? undefined : fineNow, ...(finePending ? { finePending } : {}) })
// Blows on its windows, hard enough to break them (`glassCrack` over 0.72), at the body's own place: from the front,
// the back and one side, twice, and the other side once.
const blows = (b) => {
  const [x, y, z] = b.pos
  const each = [[[x + 20, y + 4, z], [1, 0, 0]], [[x - 20, y + 4, z], [-1, 0, 0]], [[x, y + 4, z + 8], [0, 0, 1]]]
  return [...each, ...each, [[x, y + 4, z - 8], [0, 0, -1]]]
}
const SPEED = 200

// What main made of these blows on a look worn first, struck one by one after (main at 88b0865f, `wear` then
// `applyDent` blow by blow; made by #1000's `--reference` there), so no code of this change makes what it is held to.
const REFERENCE = { cells: '824f788efc90e995', surface: 'cb08fdfeef8c514f', dents: '88226ccf9b05a4e4', cracks: 'a1a65103df8730e2', shards: '91e5ef9933da5af4', refits: 3, shardCount: 5 }
const hash = (x) => createHash('sha256').update(x instanceof Uint16Array || x instanceof Uint32Array ? Buffer.from(x.buffer, x.byteOffset, x.byteLength) : JSON.stringify(x)).digest('hex').slice(0, 16)
const dentsOf = (sys, t) => { const s = sys.damage(t); return s && { impactCount: s.impactCount, impacts: [...s.impacts.subarray(0, s.impactCount * 8)], health: s.health, hoodDamage: s.hoodDamage, scuff: s.scuff, front: s.front, revision: s.revision, glassCrack: [...s.glassCrack], cornerDamage: [...s.cornerDamage], cabin: [...s.cabin] } }
const sortedShards = (x) => [...x].sort((a, b) => a.join() < b.join() ? -1 : 1)
const digest = (p, t) => {
  const last = p.refits.at(-1)
  return { cells: hash(last.kinds), surface: hash(last.surface), dents: hash(dentsOf(p.sys, t)), cracks: hash(p.sys.look(t).parts[0].cracks), shards: hash(sortedShards(p.shards)), refits: p.refits.length, shardCount: p.shards.length }
}

// 1. Without a kit, as main: worn first and struck one by one after, the look made again a window at a time.
let firstDigest
{
  const first = page()
  const B = await first.sys.spawn(making(null))
  const before = scans()
  for (const [at, n] of blows(first.bodies.get(B.id))) first.sys.hit(B, at, n, SPEED)
  // A live blow breaks one window a frame (#958, living's `breakOwedWindow`): the first on the blow, the others on the
  // frames after, and in the end the same cells as main's, which broke them all on the blow.
  const perFrame = [first.refits.length]
  for (let f = 0; f < 6; f++) { first.sys.frame(1 / 60); perFrame.push(first.refits.length - perFrame.reduce((a, b) => a + b, 0)) }
  check(perFrame.every((n) => n <= 1), `no more than one window is taken on a frame (${perFrame.join(', ')})`)
  const got = firstDigest = digest(first, B)
  check(first.sys.arrivals.worn.at(-1)?.kit === false, 'a look worn with no kit says so')
  check(got.refits === REFERENCE.refits && got.cells === REFERENCE.cells && got.surface === REFERENCE.surface, `struck after it is worn, as main: ${got.refits} remeshes, the same cells and surface`)
  check(scans() > before || first.sys.arrivals.worn.at(-1).scans > 0, 'without a kit its cells are scanned on the page\'s thread')
}

// 2. Its cells and kit late, as a car struck as it wakes: the blows wait, and it is worn from its kit in the task its
// cells come in, with every waiting blow replayed and its broken windows taken in one remesh.
const late = page()
let give
const A = await late.sys.spawn(making(new Promise((r) => (give = r))))
for (const [at, n] of blows(late.bodies.get(A.id))) late.sys.hit(A, at, n, SPEED)
check(late.made.length === 0 && late.refits.length === 0, 'struck before its look came: nothing is made, the blows wait')
const before = scans()
give(kitted)
await settle()
const stat = late.sys.arrivals.worn.at(-1)
check(late.sys.look(A).parts.length === 1 && stat?.kit === true && stat.late === true, `worn from its kit as its cells came (${stat?.dents} blows waited, ${stat?.windows} windows broken)`)
check(scans() === before && stat.scans === 0, `wearing it scanned none of its cells on the page's thread: no faces counted, no glass, outside air or windows found (${scans() - before})`)
check(late.made.length === 1, `its look made once (${late.made.length})`)
check(late.refits.length === 1, `its waiting blows' windows taken in one remesh, not one each (${late.refits.length}, against ${REFERENCE.refits} struck one by one)`)
check(stat.windows >= 2, `the blows broke windows (${stat.windows})`)
const got = digest(late, A)
for (const k of ['cells', 'surface', 'cracks', 'shards']) check(got[k] === REFERENCE[k], `the same ${k} as main's look worn first and struck after (${got[k]})`)
check(got.dents === firstDigest.dents, `the same crash-field damage state as worn first and struck after (${got.dents})`)
check(got.shardCount === REFERENCE.shardCount, `as many shards (${got.shardCount})`)
// A live blow on it afterwards finds its windows in its kit too: nothing scanned.
const live = scans()
late.sys.hit(A, blows(late.bodies.get(A.id))[0][0], [0, 0, 1], SPEED)
check(scans() === live, `a later blow on it finds its windows in its kit (${scans() - live} scans)`)

// 3. Its cells and kit there as it wakes (made ahead, street.ts `warmKits`): worn as it is born, nothing scanned.
{
  const ahead = page()
  const s0 = scans()
  const C = await ahead.sys.spawn(making(null, kitted))
  const st = ahead.sys.arrivals.worn.at(-1)
  check(ahead.sys.look(C).parts.length === 1 && st?.kit === true && st.late === false && scans() === s0, 'made ahead: worn as it is born, from its kit, nothing scanned')
}

// 4. A car gone before its look comes leaves nothing: no look, no dents, no shards.
{
  const gone = page()
  let giveG
  const G = await gone.sys.spawn(making(new Promise((r) => (giveG = r))))
  for (const [at, n] of blows(gone.bodies.get(G.id))) gone.sys.hit(G, at, n, SPEED)
  gone.sys.vanish(G)
  giveG(kitted)
  await settle()
  check(gone.made.length === 0 && gone.refits.length === 0 && gone.shards.length === 0 && gone.sys.damage(G) === null && gone.sys.look(G).parts.length === 0, 'gone before its look came, it leaves no look, no dents, no shards')
}

// 5. Kits made ahead: at most `KITS_PER_SECOND` a second, one at a time, and only for the nearest `cap` looks in reach.
{
  let t = 0
  const pace = kitPacer(4, () => t)
  let asked = 0
  for (t = 0; t < 10_000; t += 16) if (pace.due()) { asked++; pace.asked(); pace.answered() }
  check(asked <= 41 && asked >= 39, `four a second over ten seconds, answered at once (${asked})`)
  let held = 0
  t = 0
  const slow = kitPacer(4, () => t)
  for (t = 0; t < 10_000; t += 16) if (slow.due()) { held++; slow.asked() }
  check(held === 1, `none asked while one is owed (${held})`)
  const cars = [{ at: [900, 0, 0], keys: ['far/0/0'] }, { at: [30, 0, 40], keys: ['b/1/0'] }, { at: [10, 0, 0], keys: ['a/0/0', 'a/0/2'] }, { at: [60, 0, 0], keys: ['a/0/0', 'a/0/2'] }, { at: [100, 0, 0], keys: ['c/0/0'] }]
  const want = kitsWanted(cars, [0, 0, 0], 500, 3, (c) => c.at, (c) => c.keys)
  check(JSON.stringify(want) === JSON.stringify(['a/0/0', 'a/0/2', 'b/1/0']), `the nearest three looks in reach, nearest first, each once (${want.join(' ')})`)
}

if (failures.length) { console.error(`\nlook-arrival: ${failures.length} FAILED`); process.exit(1) }
console.log('\nlook-arrival: PASS')
