// A blast breaks a sculpted car (#2590): what is left of it is that same car, burnt and crumpled from the side the blast
// was on, with its glass and the panels that flew off gone. Before, the hulk and the panels were the bare 10 cm cells they
// collide with, in clean paint. Drives the real `engine/page/core.wasm` with `living()`, in solo play and in a shared world.
//
//   node kits/test/sculpted-wreck.mjs
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const element = () => ({
  hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
  style: { setProperty() {}, removeProperty() {} },
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  append() {}, replaceChildren() {}, remove() {}, checkVisibility: () => true, setAttribute() {}, addEventListener() {}, removeEventListener() {},
  querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element), firstChild: { data: '' },
})
globalThis.document = { documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.innerWidth = 1280
globalThis.innerHeight = 720

const { living } = await import('../vehicles/living/controller.ts')
const { controlsOf, numbers: motorNumbers } = await import('../../engine/page/living.ts')
const { createToldScratch, readInto } = await import('../../engine/page/told.ts')
const { setHuskStreet } = await import('../../engine/page/husk-car.ts')
const { useFineCore } = await import('../../engine/page/fine-core.ts')
const { buildCrashField, CRASH_IMPACT_FLOATS } = await import('../../engine/page/crash-field.ts')
const { detachedPanelsPartMask, panelPartMask } = await import('../../engine/page/vehicle-damage.ts')
const { computeSculptedHiddenMask } = await import('../../engine/page/vehicle-damage-map.ts')
const { writeSculptedCrashMeta, SCULPTED_CRASH_META_LAYOUT } = await import('../../engine/page/vehicle-damage-bridge.ts')
const { SCULPTED_CAR_COLOR_WGSL } = await import('../../engine/page/sculpted-car-shader.ts')
const { sculptedVisiblePartRanges } = await import('../../engine/page/sculpted-car-rig.ts')
const { SCULPTED_PART_ID } = await import('../../engine/page/sculpted-car-decode.ts')
const { serve } = await import('../../engine/test/kit.mjs')
const { LIVING, LOG, NOW } = await import('../../engine/page/frames.ts')

const core = (await WebAssembly.instantiate(await readFile(new URL('../../engine/page/core.wasm', import.meta.url)), {})).instance.exports
useFineCore(core)
const ok = (msg) => console.log(`  ok   ${msg}`)

const MODEL = 'test_wreck_sculpted', PAD = 2400, STEEL = 12, GLASS = 11, LAMP = 15, RED = (4 << 8) | STEEL
setHuskStreet({ sculptedModels: [MODEL] })

const spec = (low) => {
  const size = [42, 10, 18], cells = new Int32Array(42 * 10 * 18)
  const set = (x, y, z, k) => { cells[x + 42 * (z + 18 * y)] = k }
  for (let y = 2; y < 10; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) {
    const cabin = y >= 6
    if (cabin && (x < 10 || x >= 31)) continue
    const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
    if (x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1) set(x, y, z, cabin && y < 9 && y > 6 ? GLASS : RED)
  }
  for (const z of [3, 14]) set(41, 3, z, LAMP)
  const foot = (x, z, front) => ({ at: [x, 3, z], reach: 6, steers: front, drives: !front })
  return {
    name: 'Test Coupe', cells, size, low: [...low], controls: 'drive', seats: [[19.5, -2.2, 5.5]], eye: [19, 10, 5.5],
    motor: { front: 0, grip: 0.9, power: 60, top: 300, steer: 0.6, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 120, feet: [foot(35, 1, true), foot(35, 17, true), foot(7, 1, false), foot(7, 17, false)] },
  }
}
const putCells = (cells) => new Int32Array(core.memory.buffer, core.edits_room(cells.length), cells.length).set(cells)

/** One page over the one core. `world`: it is in a shared world, and is told what lives by its server. */
function page({ world } = {}) {
  const moving = new Map(), fires = [], scratch = createToldScratch()
  const piece = (b) => ({ born: { ...b, com: [...b.com], low: [...b.low], size: [...b.size] }, pos: b.low.map((v, a) => v + b.com[a]), rot: [0, 0, 0, 1], cell: 1, destroy() {} })
  const hear = (words, extra = {}) => {
    const told = readInto(words, scratch)
    // As the game does (physics-bridge.ts): the car's keeper hears it before the new bodies have their pieces.
    alive.heard({ age: 0, words, bodies: core.bodies_count(), tried: 0, released: false, burning: 0, flowing: false, ms: 0, ...extra }, told)
    for (const b of told.born) moving.set(b.id, piece(b))
    for (const id of told.broke) moving.delete(id)
    for (const m of told.moves) { const p = moving.get(m.id); if (p) { p.pos = [...m.pos]; p.rot = [...m.rot] } }
    for (const g of told.gone) moving.delete(g.id)
    return { broke: [...told.broke], clips: told.skinClips.map((c) => ({ ...c, params: [...c.params], off: [...c.off], size: [...c.size] })) }
  }
  const alive = living({
    send(ask) {
      if (!ask.spawn) return
      const s = ask.spawn
      putCells(s.cells)
      const n = core.living_spawn(...s.size, ...s.low, s.take ? 1 : 0), id = core.living_last()
      const words = new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice()
      new Float32Array(core.memory.buffer, core.edits_room(s.motor.length), s.motor.length).set(s.motor)
      core.living_motor(id, s.motor.length)
      hear(words, { spawned: id })
    },
    wake() {}, piece: (id) => moving.get(id),
    look: (kinds, size) => piece({ id: 0, cells: 0, size: [...size], com: [0, 0, 0], low: [0, 0, 0], faces: new Uint32Array(0) }),
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: element, key: element, cue: () => ({ remove() {} }), card() {}, notice() {}, badge() {} },
    pose: { x: 19, y: PAD / 10 + 3, z: 16, yaw: 0, pitch: 0 }, ground: () => PAD / 10, solid: () => false,
    fx: new Proxy({}, { get: (_t, k) => (k === 'day' ? () => 1 : k === 'engine' ? (at, level) => fires.push({ at: [...at], level }) : () => {}) }),
    ...(world ? { world, made: () => world.made } : {}),
  })
  return { alive, moving, fires, hear, poses: () => alive.huskCars(MODEL, []) }
}
const words = (n) => new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice()
const ground = () => {
  core.world_forget()
  const rows = []
  for (let y = PAD - 6; y < PAD; y++) for (let z = 60; z < 260; z++) rows.push(60, 320, y, z, 2)
  const edit = [1, rows.length / 5, ...rows]
  new Int32Array(core.memory.buffer, core.edits_room(edit.length), edit.length).set(edit)
  core.world_edit(-1)
}
/** Sets a blast off beside the car and gives each page every word of it, until the car has broken. */
const blow = (pages, carId, at) => {
  const all = []
  const tell = (n) => { const w = words(n); all.push(w); return pages.map((p) => p.hear(w))[0] }
  let clips = tell(core.bodies_blast(...at, 12, -1, 0)).clips
  for (let i = 0; i < 30; i++) {
    const t = tell(core.bodies_advance(1 / 60))
    clips = clips.concat(t.clips)
    if (t.broke.includes(carId)) return { clips, all }
  }
  throw new Error('the blast did not break the car')
}
const corner = (p) => {
  const [x, y, z, w] = p.rot, v = p.off.map((o) => -o)
  const t = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])]
  return [p.pos[0] + v[0] + w * t[0] + y * t[2] - z * t[1], p.pos[1] + v[1] + w * t[1] + z * t[0] - x * t[2], p.pos[2] + v[2] + w * t[2] + x * t[1] - y * t[0]]
}
const dim = (paint) => Math.max(...paint.color) < 0.13 && paint.finish.clearcoat === 0 && paint.finish.roughness > 0.8

let kept
// As the street and the garage make one (its box is told as `coarseMesh`), and one known by its model alone.
for (const [how, more] of [['a parked sculpted car', { coarseMesh: { size: [168, 40, 72], per: 4, low: [0, 0, 0] } }], ['one known by its model alone', {}]]) {
  console.log(`a rocket beside ${how}:`)
  ground()
  const p = page()
  const car = await p.alive.spawn({ ...spec([170, PAD, 150]), ...more, modelId: MODEL, husk: { id: MODEL, pack: MODEL, paint: { color: [0.7, 0.02, 0.02] } } })
  for (let i = 0; i < 20; i++) { p.hear(words(core.bodies_advance(1 / 60))); p.alive.frame(1 / 60) }
  const whole = p.poses()
  assert.equal(whole.length, 1)
  assert.ok(!whole[0].wrecked && !whole[0].loosePart && p.alive.chunks().length === 0, 'a car that lives has no wreck')
  const stood = corner(whole[0])

  // On the car's right (+z), a metre off its side.
  const { clips, all } = blow([p], car.id, [191, PAD + 3, 150 + 18 + 9])
  kept = { all, clips }
  const hulkClip = clips.find((c) => c.cutKind === 4), panels = clips.filter((c) => c.cutKind === 5 && c.params[1] < 0.5)
  assert.ok(hulkClip && panels.length >= 2, `the core left a hulk and ${panels.length} panels`)
  assert.ok(hulkClip.params[3] > 0.8, `the core says which side the blast was on (${hulkClip.params.slice(1, 4).map((v) => v.toFixed(2))})`)
  const poses = p.poses()
  const hulk = poses.find((q) => q.key === hulkClip.childId)
  assert.ok(hulk, 'the hulk is drawn as the car it was, not as its cells')
  assert.deepEqual(hulk.size, [42, 10, 18])
  assert.ok(hulk.wrecked && hulk.hide.includes(p.moving.get(hulk.key)), 'its cells are hidden by the mesh')
  const after = corner(hulk)
  assert.ok(after.every((v, a) => Math.abs(v - stood[a]) < 6), `it stands where the car stood (${stood.map((v) => v.toFixed(1))} -> ${after.map((v) => v.toFixed(1))})`)
  ok('the hulk is the car\'s own mesh, where the car was')

  const flown = Math.round(hulkClip.params[0])
  assert.equal(hulk.partMask & detachedPanelsPartMask(flown), 0, 'the panels that flew off are missing from it')
  const seen = computeSculptedHiddenMask({ ...hulk, glassCrack: hulk.hide[0].deform.glassCrack }, 'hero')
  assert.equal(seen.shatteredGlass & 0xf, 0xf, 'no glass is left in it')
  for (const c of panels) {
    const q = poses.find((x) => x.key === c.childId)
    assert.ok(q?.loosePart, 'each panel flies as that part of the mesh')
    assert.equal(q.partMask >>> 0, panelPartMask(Math.round(c.params[0])) >>> 0)
    assert.ok(!q.detachedPanels && !q.wrecked)
    assert.ok(corner(q).every((v, a) => Math.abs(v - stood[a]) < 8), 'and starts where it was on the car')
  }
  assert.equal(poses.length, 1 + panels.length, 'and the car itself is drawn no more')
  ok(`${panels.length} panels fly off as parts of the mesh, and are missing from the hulk`)

  assert.ok(poses.every((q) => dim(q.paint) && q.plate === null), 'burnt paint, no plate')
  const deform = hulk.hide[0].deform
  assert.equal(deform.burnt, 1)
  const meta = new Float32Array(16)
  const grid = { dims: [40, 14, 20], texel: 4, detail: true, scuff: 1, prevDims: [40, 14, 20], prevTexel: 4, prevDiffers: false }
  const fit = { crashOrigin: [0, 0, 0], crashScale: 4 }, told = SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 3
  assert.ok(writeSculptedCrashMeta(meta, 0, grid, fit))
  assert.equal(meta[told], 1, 'a car that lives is scuffed at most')
  assert.ok(writeSculptedCrashMeta(meta, 0, { ...grid, burnt: 1 }, fit))
  assert.equal(meta[told], 2, 'and the shader is told of one that burnt')
  assert.match(SCULPTED_CAR_COLOR_WGSL, /surf = vehicleDamagePaintWear\([^;]*;\s*surf = vehicleDamageLampWear\([^;]*;\s*surf = vehicleDamageChar\(/, 'the soot goes over the wear')
  assert.match(SCULPTED_CAR_COLOR_WGSL, /outColor = vehiclePbrGlassShade\([^;]*;\s*if \(SCULPTED_CRASH_DEFORM\) \{[^}]*outColor \*= 1\.0 - clamp\(sculptedCrashMeta\[in\.car\]\.crashFlags\.w - 1\.0/, 'and no lamp lens shines through it')
  ok('burnt: the paint, and by the shader everything else')

  // The brakes sit on hubs, which no bit of the mask speaks for: they are the hulk's, never a flying door's.
  const ranges = Object.values(SCULPTED_PART_ID).map((partId, i) => ({ partId, paneId: 0, first: i * 3, count: 3 }))
  const drawn = (mask) => sculptedVisiblePartRanges(ranges, mask, 0, true, []).reduce((sum, r) => sum + r.count / 3, 0)
  const door = poses.find((x) => x.loosePart)
  assert.equal(drawn(door.partMask), door.partMask.toString(2).replaceAll('0', '').length, 'a loose panel draws that panel and nothing else')
  assert.equal(drawn(0xffffffff), ranges.length)

  // The dent: deeper on the side the blast stood on than on the other.
  const field = buildCrashField(deform, false)
  assert.ok(field && field.dims[0] > 1)
  let near = 0
  for (let i = 0; i < deform.impactCount; i++) {
    const o = i * CRASH_IMPACT_FLOATS
    if (deform.impacts[o + 2] > deform.fineSize[2] * 0.9 && deform.impacts[o + 5] < -0.8) near++
  }
  assert.equal(near, 3, 'it is struck in from the blast\'s side')
  ok('crumpled from the side the blast was on')

  p.alive.frame(1 / 60)
  for (const q of poses) assert.ok(p.moving.get(q.key).charred > 0.8, 'and its cells are dark while the mesh loads')
  const needs = new Map()
  p.alive.huskNeeds([190, PAD, 160], needs)
  assert.ok(needs.get(MODEL) < 100, 'the wreck keeps its model loaded')
  p.fires.length = 0
  for (let i = 0; i < 30; i++) p.alive.frame(1 / 60)
  assert.ok(p.fires.length > 0 && p.fires.every((f) => f.level > 0.9 && Math.abs(f.at[0] - 190) < 60), 'it burns')
  assert.equal(p.alive.chunks().filter((c) => c.cutKind === 4 && c.hulkWheels).length, 1, 'and stands on its wheels, over its scorch')
  ok('it burns, keeps its model and its wheels')

  // It lies there, and what it holds goes with it.
  for (let i = 0; i < 60; i++) { p.hear(words(core.bodies_advance(1 / 60))); p.alive.frame(1 / 60) }
  assert.ok(p.poses().some((q) => q.wrecked), 'it is still there a second later')
  p.moving.clear()
  p.alive.frame(1 / 60)
  assert.equal(p.poses().length, 0)
  assert.equal(p.alive.chunks().length, 0)
  p.fires.length = 0
  p.alive.frame(1 / 60)
  assert.equal(p.fires.length, 0)
  ok('and nothing is kept once its bodies are gone')
}

console.log('for somebody who joins later, told of the pieces and not of the car:')
{
  const p = page()
  for (const w of kept.all) p.hear(w)
  p.alive.frame(1 / 60)
  const left = kept.clips.filter((c) => c.cutKind === 4 || (c.cutKind === 5 && c.params[1] < 0.5)).map((c) => p.moving.get(c.childId)).filter(Boolean)
  assert.ok(left.length >= 3)
  assert.ok(left.every((b) => b.charred > 0.8), 'the pieces are burnt, never clean paint')
  ok('the pieces are dark')
}

console.log('in a shared world:')
for (const first of ['the log', 'the word that it lives no more']) {
  ground()
  const record = () => ({ box: [170, PAD, 150, 212, PAD + 10, 168], name: 'Test Coupe', facts: {}, controls: controlsOf({ scheme: 'drive', motor: spec([0, 0, 0]).motor, size: [42, 10, 18], husk: { id: MODEL, pack: MODEL } }) })
  const world = { base: '', me: 'a', made: { all: new Map([['car', record()]]), on() {} }, fetch: async () => new Response('{}'), ask: async () => true, drive() {}, ride: async () => 'ok', onliving: null }
  const p = page({ world })
  const s = spec([170, PAD, 150])
  putCells(s.cells)
  const n = core.living_spawn(...s.size, ...s.low, 0), id = core.living_last(), born = words(n)
  const m = motorNumbers(s.motor)
  new Float32Array(core.memory.buffer, core.edits_room(m.length), m.length).set(m)
  core.living_motor(id, m.length)
  p.hear(born)
  world.onliving({ thing: 'car', body: id })
  for (let i = 0; i < 10; i++) { p.hear(words(core.bodies_advance(1 / 60))); p.alive.frame(1 / 60) }
  assert.equal(p.poses().length, 1)
  const { clips, all: log } = blow([{ hear: unseen }], id, [191, PAD + 3, 150 - 9])
  if (first !== 'the log') world.onliving({ thing: 'car', body: 0 })
  for (const w of log) p.hear(w)
  if (first === 'the log') world.onliving({ thing: 'car', body: 0 })
  p.alive.frame(1 / 60)
  const hulk = p.poses().find((q) => q.key === clips.find((c) => c.cutKind === 4).childId)
  assert.ok(hulk?.wrecked && dim(hulk.paint), `the wreck is the car's when ${first} comes first`)
  ok(`the same wreck when ${first} comes first`)
}

/** What the server tells a page that joins now: the log as words, who lives as it says it. */
async function readFrames(url) {
  const over = new AbortController(), frames = [], late = setTimeout(() => over.abort(), 8000)
  let rest = Buffer.alloc(0), soon
  try {
    for await (const chunk of (await fetch(`${url}/world/stream?from=0`, { signal: over.signal })).body) {
      rest = Buffer.concat([rest, chunk])
      while (rest.length >= 12 && rest.length >= 12 + rest.readUInt32LE(8)) {
        const kind = rest.readUInt32LE(0), payload = Uint8Array.from(rest.subarray(12, 12 + rest.readUInt32LE(8)))
        rest = rest.subarray(12 + payload.length)
        if (kind === LOG) frames.push({ kind, words: new Uint32Array(payload.buffer).slice(4) })
        else if (kind === LIVING) frames.push({ kind, json: JSON.parse(new TextDecoder().decode(payload)) })
        else if (kind === NOW) soon ??= setTimeout(() => over.abort(), 300)
      }
    }
  } catch { /* it has told what there is */ } finally { clearTimeout(late); clearTimeout(soon) }
  return frames
}
console.log('for somebody who joins a real server after the car broke:')
{
  const dir = await mkdtemp(join(tmpdir(), 'engine-sculpted-wreck-'))
  const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
  const ask = async (body) => {
    const r = await fetch(`${server.url}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'tester', wait: true, ...body }) })
    if (!r.ok) throw new Error(`the world refused: ${await r.text()}`)
    return true
  }
  const at = async (path) => (await fetch(`${server.url}/world/${path}`)).json()
  const until = async (what, get) => {
    for (const began = Date.now(); Date.now() - began < 15_000; await new Promise((r) => setTimeout(r, 100))) { const v = await get(); if (v) return v }
    throw new Error(`never: ${what}`)
  }
  try {
    const y = (await at('at?x=780&y=2400&z=4080')).ground + 1
    // Made as the game makes one: the page that spawns it posts its cells and its controls.
    const maker = page({ world: { base: `${server.url}/world`, me: 'tester', made: { all: new Map(), on() {} }, fetch: (url, init) => fetch(url, init), ask, drive() {}, ride: async () => 'ok', onliving: null } })
    const spawned = maker.alive.spawn({ ...spec([760, y, 4074]), modelId: MODEL, husk: { id: MODEL, pack: MODEL, paint: { color: [0.7, 0.02, 0.02] } } })
    spawned.catch(() => {})
    const lives = async () => (await readFrames(server.url)).some((f) => f.kind === LIVING && f.json.body)
    await until('the car lives', lives)
    assert.ok(!(await readFrames(server.url)).some((f) => f.json?.wreck), 'nobody is told of a wreck while the car lives')
    assert.ok(await ask({ blast: [781, y + 3, 4074 + 18 + 9], radius: 12 }))
    const frames = await until('a joiner is told what the wreck was', async () => {
      const all = await readFrames(server.url)
      return all.some((f) => f.json?.wreck) && all
    })
    const world = { base: '', me: 'b', made: { all: new Map(), on() {} }, fetch: async () => new Response('{}'), ask: async () => true, drive() {}, ride: async () => 'ok', onliving: null }
    const p = page({ world })
    for (const f of frames) {
      if (f.kind === LOG) p.hear(f.words)
      else if (f.kind === LIVING) { if (f.json.wreck) world.onwreck(f.json.wreck); else world.onliving(f.json) }
    }
    p.alive.frame(1 / 60)
    const poses = p.poses(), hulk = poses.find((q) => q.wrecked)
    assert.ok(hulk && dim(hulk.paint), 'they see the burnt car, not its cells')
    // (The box the world knows a car by is the one its cells fill: this one has an empty row on three sides.)
    assert.deepEqual(hulk.size, [42, 8, 16], 'as large as a page that saw it live has it')
    assert.ok(corner(hulk).every((v, a) => Math.abs(v - [760, y + 2, 4075][a]) < 6), 'where it stood')
    assert.ok(poses.some((q) => q.loosePart), 'and its panels')
    ok('they see the same wreck')
  } finally {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  }
}
/** What the words say, with no page to act on them. */
function unseen(w) {
  const told = readInto(w, createToldScratch())
  return { broke: [...told.broke], clips: told.skinClips }
}
console.log('sculpted wreck: all checks pass')
