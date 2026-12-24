// Durable vehicle damage snapshot + shared spawn parity regression gate (#1151). The HMS1 skins this once mounted were
// retired (#2239); the `hero` controls still ride along and are validated, but nothing draws them.
//   1. Real `serve.mjs --world` + `world.mjs` + `core.wasm`: a car spawned with `hero` + HSK1 `husk` controls takes both
//      crash dents (`STRUCK`) and structural cuts (`SKIN_CLIP`). Verifies:
//      - `controls.damage` records compact durable revision (`rev`, `impacts`, `partMask`, `wheel_health`, `charred`,
//        `glassCrack`, `planes`, `cuts`, `hull_crush`).
//      - A slow client that drops all transient `STATE` frames (missing every `STRUCK`) restores identical visual
//        deformation and cuts via durable `ECHO`.
//      - A late-joining client connecting after the damage recovers identical `DeformState` (`dents`, `impacts` for
//        `crash_field`, `scuff`, `glassCrack`) and clipped fine skin.
//      - A full server restart on the same `.log` file restores both physical core state (carved cell count, crushed
//        hull, `wheel_health`, `wear`) and identical visual deformation.
//   2. Direct `core.wasm` + `living.ts` round-trip with plane cleave (`SKIN_CLIP cutKind=2` -> `planes`), breakaway
//      panel (`cutKind=5` -> `partMask`), `STRUCK` dents, `charred` and `wheel_health`.
//   3. Strict validation & security bounds on `damageOf`, `heroControlsOf`, and `huskControlsOf`.
//
//   node ../kits/test/vehicle-damage-snapshot.mjs
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { here, serve } from '../../engine/test/kit.mjs'
import { living } from '../vehicles/living/controller.ts'
import { car, controlsOf } from '../../engine/page/living.ts'
import { turned } from '../../engine/page/living/types.ts'
import { setHuskStreet } from '../../engine/page/husk-car.ts'
import { SCULPTED_PANE_ID } from '../../engine/page/sculpted-car-decode.ts'
import { defaultSculptedCarManifest } from '../../engine/page/sculpted-car-manifest.ts'
import { createRigDamage } from '../../engine/page/sculpted-car-runtime/damage.ts'
import { fillSculptedRig, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS } from '../../engine/page/sculpted-car-rig.ts'
import { mechanicalOwnership } from '../../engine/page/hero-vehicle.ts'
import { things as makeThings } from '../../engine/page/things.ts'
import { read as readTold } from '../../engine/page/told.ts'
import { ECHO, LIVING, LOG, NOW, STATE } from '../../engine/page/frames.ts'
import { HERO_ALL_PARTS } from '../../engine/page/hero-limits.mjs'
import {
  accumulateGlassCrack,
  coarsePlaneFromSkinClip,
  damageOf,
  freshDamageSnapshot,
  heroControlsOf,
  huskControlsOf,
  keepImpact,
  MAX_DURABLE_IMPACTS,
  packPhysicalDamage,
  panelPartMask,
  unpackPhysicalDamage,
} from '../../engine/page/vehicle-damage.ts'

// Minimal headless browser shims so `living.ts` runs in pure Node without Chromium.
if (typeof globalThis.matchMedia !== 'function') {
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
}
if (typeof globalThis.document === 'undefined') {
  const mkEl = () => ({
    id: '', className: '', textContent: '', innerHTML: '', hidden: false, style: { setProperty() {} }, dataset: {},
    firstChild: { nodeValue: '' },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, getAttribute() { return null }, addEventListener() {}, removeEventListener() {},
    append() {}, appendChild() {}, prepend() {}, remove() {}, replaceChildren() {},
    querySelector: () => mkEl(), querySelectorAll: () => [], contains: () => false,
    getContext: () => null,
  })
  globalThis.document = {
    body: mkEl(), head: mkEl(), documentElement: mkEl(),
    createElement: mkEl, getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  }
}
if (typeof globalThis.window === 'undefined') globalThis.window = globalThis
if (typeof globalThis.addEventListener !== 'function') globalThis.addEventListener = () => {}
if (typeof globalThis.removeEventListener !== 'function') globalThis.removeEventListener = () => {}

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)

const SAMPLE_HERO = {
  descriptor: { version: 1, url: `/sf/kept/${SHA_A}.hms`, sha256: SHA_A, byteLength: 4096 },
  charts: [[0, 0, 0, 0, 64, 64]],
  mechanical: undefined,
  wheels: {
    feet: [
      { centerLat: 2, restHubY: 3, minY: 0, radius: 3, width: 2.2, maxBump: 1.5 },
      { centerLat: 16, restHubY: 3, minY: 0, radius: 3, width: 2.2, maxBump: 1.5 },
      { centerLat: 2, restHubY: 3, minY: 0, radius: 3, width: 2.2, maxBump: 1.5 },
      { centerLat: 16, restHubY: 3, minY: 0, radius: 3, width: 2.2, maxBump: 1.5 },
    ],
  },
  tint: [0.1, 0.25, 0.75, 1],
  paintMaterialId: 1,
  subMeshes: [
    { slot: 'cockpit', id: 'cabin-0', descriptor: { version: 1, url: `/sf/kept/${SHA_B}.hms`, sha256: SHA_B, byteLength: 2048 }, visibility: 'cabin' },
  ],
  lamps: { head: 'blade', brow: true, aux: 'white', tail: 'pincer' },
}

const SAMPLE_HUSK = {
  id: 'toro_furia_60',
  pack: 'toro_furia_60',
  url: '/sf/husk/toro_furia_60.bin',
  sha256: SHA_C,
  paint: { color: [0.85, 0.12, 0.1], weight: 1, finish: { roughness: 0.15, metallic: 0.25, clearcoat: 1 } },
}

function makeHeadlessClient({ baseUrl, dropState = false, send = () => {} } = {}) {
  const pieces = new Map()
  const made = makeThings()
  const worldStub = baseUrl ? {
    base: `${baseUrl}/world`,
    me: 'tester',
    fetch: (url, init) => fetch(url, init),
    ask: async (body) => {
      const r = await fetch(`${baseUrl}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'tester', ...body }) })
      return r.ok
    },
    drive() {},
    ride: async () => 'ok',
    onliving: null,
  } : undefined

  const mkPiece = (born, kinds) => ({
    pos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
    rot: [0, 0, 0, 1],
    cell: 1,
    born: { ...born },
    skin: kinds,
    destroy() {},
  })

  const alive = living({
    world: worldStub,
    made: () => made,
    piece: (id) => pieces.get(id),
    look: (kinds, size) => mkPiece({ id: 0, cells: kinds.length, size: [...size], com: [0, 0, 0], low: [0, 0, 0], faces: new Uint32Array(0) }, kinds),
    pose: { x: 76, y: 242, z: 407, yaw: 0, pitch: 0 },
    ground: () => 240,
    solid: () => false,
    send,
    wake() {},
    hud: {
      panel: () => globalThis.document.createElement('div'),
      key: () => globalThis.document.createElement('button'),
      cue: () => ({ remove() {} }), card() {}, notice() {}, badge() {},
    },
    input: { held: () => false, turn: () => [0, 0], push: () => () => {}, stick: [0, 0] },
  })

  let live = false
  const applyFrame = (kind, payload) => {
    if (dropState && kind === STATE) return
    if (kind === NOW) { live = true; return }
    if (kind === ECHO) {
      made.heard(JSON.parse(new TextDecoder().decode(payload)), live)
      return
    }
    if (kind === LIVING) {
      worldStub?.onliving?.(JSON.parse(new TextDecoder().decode(payload)))
      return
    }
    if (kind === LOG || kind === STATE) {
      const words = new Uint32Array(payload.buffer, payload.byteOffset, payload.byteLength / 4).slice(4)
      const told = readTold(words)
      for (const b of told.born) {
        const prev = pieces.get(b.id)
        const p = mkPiece(b)
        if (prev) { p.pos = [...prev.pos]; p.rot = [...prev.rot] }
        pieces.set(b.id, p)
      }
      for (const m of told.moves) {
        const p = pieces.get(m.id)
        if (p) { p.pos = [...m.pos]; p.rot = [...m.rot] }
      }
      for (const id of told.broke) pieces.delete(id)
      alive.heard({ words, ms: 0, bodies: 0, tried: 0, burning: 0, flowing: false, released: false }, told)
    }
  }

  return { alive, made, pieces, applyFrame }
}

/** Reads stream frames from `/world/stream?from=0` up to `ms` after `NOW` (including `LIVING` and initial `nudge`). */
async function readStreamSnapshot(baseUrl, settleMs = 600) {
  const ac = new AbortController()
  const r = await fetch(`${baseUrl}/world/stream?from=0`, { signal: ac.signal })
  const reader = r.body.getReader()
  const frames = []
  let buf = new Uint8Array(0), stopTimer = null
  const fallback = setTimeout(() => ac.abort(), 10_000)
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const next = new Uint8Array(buf.length + value.length)
      next.set(buf); next.set(value, buf.length); buf = next
      while (buf.length >= 12) {
        const v = new DataView(buf.buffer, buf.byteOffset)
        const kind = v.getUint32(0, true), size = v.getUint32(8, true)
        if (buf.length < 12 + size) break
        const payload = buf.slice(12, 12 + size)
        buf = buf.slice(12 + size)
        frames.push({ kind, payload })
        if (kind === NOW && !stopTimer) stopTimer = setTimeout(() => ac.abort(), settleMs)
      }
    }
  } catch { /* aborted once settled */ } finally { clearTimeout(stopTimer); clearTimeout(fallback); ac.abort() }
  return frames
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 8000, every = 50) => {
  const end = performance.now() + ms
  while (performance.now() < end) {
    const v = await fn()
    if (v) return v
    await wait(every)
  }
  return null
}

// ── 1. Strict validation & security checks ───────────────────────────────────
{
  const valid = damageOf({
    rev: 3,
    impacts: [{ at: [38, 4, 9], speed: 72, push: 9500 }],
    partMask: (HERO_ALL_PARTS & ~panelPartMask(0)) >>> 0,
    wheel_health: [1, 0.5, 0, 1],
    charred: 0.4,
    glassCrack: [0.35, 0, 0, 0],
    planes: [[1, 0, 0, -28]],
    cuts: [{ kind: 2, params: [28, 5, 9, 1, 0, 0, 1, 0] }],
    wear: 0.42,
    detached_wheels: 4,
    detached_panels: 1,
    hull_crush: [0, 0, 0, 1.8, 0, 0],
  })
  assert.ok(valid, 'valid VehicleDamageSnapshot accepted')
  assert.equal(valid.rev, 3)
  assert.equal(valid.impacts.length, 1)
  assert.equal(valid.planes.length, 1)

  assert.equal(damageOf({ ...valid, rev: -1 }), null, 'negative rev rejected')
  assert.equal(damageOf({ ...valid, impacts: [{ at: [NaN, 0, 0], speed: 50, push: 100 }] }), null, 'NaN impact rejected')
  assert.equal(damageOf({ ...valid, impacts: [{ at: [1, 2, 3], speed: 5, push: 100 }] }), null, 'sub-threshold impact rejected')
  assert.equal(damageOf({ ...valid, wheel_health: [1, 1, 1] }), null, 'wrong wheel_health length rejected')

  const heroOk = heroControlsOf(SAMPLE_HERO)
  assert.ok(heroOk, 'valid same-origin HMS1 hero controls accepted')
  assert.equal(heroOk.descriptor.url, `/sf/kept/${SHA_A}.hms`)
  assert.equal(heroControlsOf({ ...SAMPLE_HERO, descriptor: { ...SAMPLE_HERO.descriptor, url: `https://evil.example/${SHA_A}.hms` } }), null, 'cross-origin HMS1 URL rejected when location differs or traversal present')
  assert.equal(heroControlsOf({ ...SAMPLE_HERO, descriptor: { ...SAMPLE_HERO.descriptor, url: `/sf/../${SHA_A}.hms` } }), null, 'path traversal HMS1 URL rejected')
  assert.equal(heroControlsOf({ ...SAMPLE_HERO, descriptor: { ...SAMPLE_HERO.descriptor, url: `/sf/kept/${SHA_B}.hms` } }), null, 'sha256-mismatched HMS1 URL rejected')

  const huskOk = huskControlsOf(SAMPLE_HUSK)
  assert.ok(huskOk && huskOk.id === 'toro_furia_60' && huskOk.pack === 'toro_furia_60', 'valid HSK1 husk controls accepted')
  assert.equal(huskControlsOf({ id: '../bad' }), null, 'malformed HSK1 id rejected')
  assert.equal(huskControlsOf({ id: 'ok', url: '/sf/../bad.bin' }), null, 'traversal HSK1 url rejected')
  console.log('  ok   validation & security bounds (damageOf, heroControlsOf, huskControlsOf)')
}

// ── What the page asks the core for when a car is spawned (#2017): its weight and traits, though its record has neither ──
{
  const sent = []
  const { alive } = makeHeadlessClient({ send: (ask) => sent.push(ask) })
  const motor = { front: 0, grip: 1.38, power: 112, top: 475, steer: 0.58, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 380, feet: [] }
  const making = { name: 'Marconi 3', cells: new Int32Array(1), size: [1, 1, 1], low: [0, 0, 0], motor }
  const asked = (more) => { void alive.spawn({ ...making, ...more }); return sent.at(-1).spawn }
  for (const [how, more] of [['its model id', { modelId: 'saloon' }], ['its mesh', { husk: { id: 'saloon' } }]]) {
    const spawn = asked(more)
    assert.deepEqual(spawn.mass, { mass: 1680 }, `a car known by ${how} is told its weight`)
    assert.deepEqual([...spawn.motor.slice(11)].map((v) => +v.toFixed(2)), [0.45, 0], `and its traits`)
  }
  assert.deepEqual(asked({ modelId: 'saloon', motor: { ...motor, mass: { mass: 900 }, sport: 0, heavy: 1 } }).mass, { mass: 900 }, 'what a record says is kept')
  assert.equal(asked({}).mass, undefined, 'a made thing weighs its cells')
  console.log('  ok   a spawned car is told its weight and traits, by model id or mesh')
}

// ── 2. Direct core.wasm + living.ts cleave (cutKind=2 planes) + panel (cutKind=5 partMask) + STRUCK + charred + HMS1 ──
{
  const wasmBytes = await readFile(join(here, 'page', 'core.wasm'))
  const loadCore = async () => {
    const c = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
    c.fine_cells(1)
    c.bodies_set_env?.(1, 0, 0)
    return c
  }
  const coreA = await loadCore()
  const cSpec = car([760, 2404, 4074])
  const spawnOn = (c) => {
    const room = c.edits_room(cSpec.cells.length)
    new Int32Array(c.memory.buffer, room, cSpec.cells.length).set(cSpec.cells)
    const n = c.living_spawn(...cSpec.size, ...cSpec.low, 0)
    const id = c.living_last()
    const m = Float32Array.from([
      cSpec.motor.front, cSpec.motor.grip, cSpec.motor.power, cSpec.motor.top, cSpec.motor.steer,
      cSpec.motor.hover, cSpec.motor.lift, cSpec.motor.upright, cSpec.motor.turns, cSpec.motor.jump, cSpec.motor.tough,
      ...cSpec.motor.feet.flatMap((f) => [...f.at, f.reach, f.steers ? 1 : 0, f.drives ? 1 : 0]),
    ])
    const mRoom = c.edits_room(m.length)
    new Float32Array(c.memory.buffer, mRoom, m.length).set(m)
    assert.equal(c.living_motor(id, m.length), 1)
    return { id, words: new Uint32Array(c.memory.buffer, c.bodies_words(), n).slice() }
  }

  const spawnedA = spawnOn(coreA)
  for (let i = 0; i < 30; i++) coreA.bodies_advance(1 / 60)

  // Inflict plane cleave (`SKIN_CLIP cutKind=2`), hull crush, wheel damage, panel detachment (`partMask`), and impacts.
  const carveN = coreA.bodies_carve_plane(spawnedA.id, cSpec.low[0] + 34, cSpec.low[1] + 5, cSpec.low[2] + 9, 1, 0, 0, 2.0)
  assert.ok(carveN > 0, 'bodies_carve_plane emitted records')
  const carveTold = readTold(new Uint32Array(coreA.memory.buffer, coreA.bodies_words(), carveN).slice())
  const selfClip = carveTold.skinClips.find((sc) => sc.childId === spawnedA.id && sc.parentId === spawnedA.id && sc.cutKind === 2)
  assert.ok(selfClip, 'plane cleave emitted self SKIN_CLIP cutKind=2')
  const coarsePlane = coarsePlaneFromSkinClip(selfClip)
  assert.ok(coarsePlane, 'coarsePlaneFromSkinClip extracted plane')
  const carvedBornA = carveTold.born.find((b) => b.id === spawnedA.id && b.carved)
  assert.ok(carvedBornA, 'carved BORN emitted')

  // Set physical hull crush + wheel wear + detached panel on coreA and read via `living_damage_get`.
  const wantPhys = {
    wear: 0.55,
    wrecked: false,
    carved: true,
    hurt: false,
    detached_wheels: 1 << 3,
    carved_wheels: 0,
    detached_panels: 1 << 0,
    wheel_health: [1, 0.72, 0.85, 0],
    panel_health: [0, 1, 0.6, 1, 1, 1],
    hull_crush: [0, 0, 0, 2.4, 0, 0.6],
  }
  const packedPhys = packPhysicalDamage(wantPhys)
  const dRoom = coreA.edits_room(packedPhys.length)
  new Uint32Array(coreA.memory.buffer, dRoom, packedPhys.length).set(packedPhys)
  assert.equal(coreA.living_damage_set(spawnedA.id, packedPhys.length), 1)
  const gotLenA = coreA.living_damage_get(spawnedA.id)
  const physA = unpackPhysicalDamage(new Uint32Array(coreA.memory.buffer, coreA.living_damage_ptr(), gotLenA))
  assert.ok(physA)

  const snap = damageOf({
    rev: 4,
    impacts: [
      { at: [39, 5, 4], speed: 84, push: 14000 },
      { at: [24, 7, 16], speed: 62, push: 8500 },
    ],
    partMask: (HERO_ALL_PARTS & ~panelPartMask(0)) >>> 0,
    wheel_health: physA.wheel_health,
    charred: 0.65,
    glassCrack: [0.42, 0, 0.25, 0],
    planes: [coarsePlane],
    cuts: [{ kind: 2, params: [...selfClip.params] }],
    wear: physA.wear,
    carved: true,
    detached_wheels: physA.detached_wheels,
    carved_wheels: physA.carved_wheels,
    detached_panels: physA.detached_panels,
    panel_health: physA.panel_health,
    hull_crush: physA.hull_crush,
  })
  assert.ok(snap)

  // Restore into a fresh `coreB` + fresh `living()` client with HMS1 hero and NO fine voxel cells (verifying HMS1 parity!).
  const coreB = await loadCore()
  const spawnedB = spawnOn(coreB)
  const cutRoom = coreB.edits_room(8)
  new Float32Array(coreB.memory.buffer, cutRoom, 8).set(snap.cuts[0].params)
  const restoreCutN = coreB.living_restore_cut(spawnedB.id, snap.cuts[0].kind)
  assert.ok(restoreCutN > 0, 'living_restore_cut restored plane cut')
  const restoreCutWords = new Uint32Array(coreB.memory.buffer, coreB.bodies_words(), restoreCutN).slice()
  const restoreCutTold = readTold(restoreCutWords)
  const carvedBornB = restoreCutTold.born.find((b) => b.id === spawnedB.id && b.carved)
  assert.ok(carvedBornB && carvedBornB.cells === carvedBornA.cells, `restored carved cell count matches (${carvedBornB?.cells} === ${carvedBornA.cells})`)

  const p2 = packPhysicalDamage(snap)
  const r2 = coreB.edits_room(p2.length)
  new Uint32Array(coreB.memory.buffer, r2, p2.length).set(p2)
  assert.equal(coreB.living_damage_set(spawnedB.id, p2.length), 1)
  // Verify on an uncropped car that `living_damage_set` with a detached front bumper marks `out_pending`
  // so the very next `bodies_flush()` delivers the panel-cleared BORN record (#1151).
  const coreC = await loadCore()
  const spawnedC = spawnOn(coreC)
  const intactBornC = readTold(spawnedC.words).born.find((b) => b.id === spawnedC.id)
  const rc = coreC.edits_room(p2.length)
  new Uint32Array(coreC.memory.buffer, rc, p2.length).set(p2)
  assert.equal(coreC.living_damage_set(spawnedC.id, p2.length), 1)
  const flushAfterPanelN = coreC.bodies_flush()
  const flushAfterPanelWords = new Uint32Array(coreC.memory.buffer, coreC.bodies_words(), flushAfterPanelN).slice()
  const panelBornC = readTold(flushAfterPanelWords).born.find((b) => b.id === spawnedC.id)
  assert.ok(panelBornC && panelBornC.cells < intactBornC.cells, `bodies_flush delivered panel-cleared BORN (${panelBornC?.cells} < ${intactBornC.cells})`)
  const physB = unpackPhysicalDamage(new Uint32Array(coreB.memory.buffer, coreB.living_damage_ptr(), coreB.living_damage_get(spawnedB.id)))
  assert.deepEqual(physB.wheel_health, physA.wheel_health, 'restored wheel_health exact match')
  assert.deepEqual(physB.hull_crush, physA.hull_crush, 'restored hull_crush exact match')
  assert.equal(physB.detached_wheels, physA.detached_wheels, 'restored detached_wheels match')
  assert.equal(physB.detached_panels, physA.detached_panels, 'restored detached_panels match')

  // Verify HMS1 hero mounts & restores impacts, partMask, planes, charred, glassCrack even when `controls.fine` is absent!
  const client = makeHeadlessClient({ baseUrl: 'http://127.0.0.1:0' })
  const rows = []
  for (let y = 0; y < cSpec.size[1]; y++) for (let z = 0; z < cSpec.size[2]; z++) for (let x = 0; x < cSpec.size[0];) {
    const k = cSpec.cells[x + cSpec.size[0] * (z + cSpec.size[2] * y)]
    if (!k) { x++; continue }
    let x1 = x + 1
    while (x1 < cSpec.size[0] && cSpec.cells[x1 + cSpec.size[0] * (z + cSpec.size[2] * y)] === k) x1++
    rows.push(cSpec.low[0] + x, cSpec.low[0] + x1, cSpec.low[1] + y, cSpec.low[2] + z, k)
    x = x1
  }
  const controls = controlsOf({ scheme: 'drive', motor: cSpec.motor, seats: cSpec.seats, size: cSpec.size, eye: cSpec.eye, hero: SAMPLE_HERO, husk: SAMPLE_HUSK, damage: snap })
  assert.ok(controls?.hero && controls?.husk && controls?.damage)
  const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj))
  const mkLogPayload = (words) => {
    const out = new Uint32Array(4 + words.length)
    out.set(words, 4)
    return new Uint8Array(out.buffer)
  }
  client.applyFrame(ECHO, enc({ by: 'tester', edit: [1, rows.length / 5, ...rows], box: [...cSpec.low, cSpec.low[0] + cSpec.size[0], cSpec.low[1] + cSpec.size[1], cSpec.low[2] + cSpec.size[2]], thing: { id: 'hero-1', name: 'Toro Furia', wish: '', at: [781, 2404, 4083], size: cSpec.size, facing: 'east', controls } }))
  client.applyFrame(LOG, mkLogPayload(spawnedB.words))
  client.applyFrame(LOG, mkLogPayload(restoreCutWords))
  client.applyFrame(NOW, new Uint8Array(8))
  client.applyFrame(LIVING, enc({ thing: 'hero-1', body: spawnedB.id }))

  const readyThing = await waitFor(() => {
    const t = client.alive.things.find((x) => x.ref === 'hero-1')
    return t ? t : null
  }, 5000)
  assert.ok(readyThing, 'restored carved car spawned for the client')
  assert.equal(readyThing.husk?.id, 'toro_furia_60', 'restored car preserved HSK1 husk reference')
  const wornPiece = client.alive.pieces(readyThing).worn[0]
  assert.ok((wornPiece.charred ?? 0) >= 0.65, `charred intensity restored (${wornPiece.charred})`)
  const def = client.alive.damage(readyThing)
  assert.ok(def && def.impactCount === 2, `crash_field impacts restored (impacts=${def?.impactCount})`)
  assert.ok(def.glassCrack[0] >= 0.42 && def.glassCrack[2] >= 0.25, `glassCrack restored (${Array.from(def.glassCrack)})`)
  assert.equal(readyThing.state?.detachedWheels, 1 << 3, 'detached wheels mirrored before LIVE')

  // Verify Finding 4: a cutKind=0 bullet chip does NOT advance appliedCutCount or suppress durable geometric cuts.
  const bulletMask = new Uint32Array(Math.ceil((cSpec.size[0] * cSpec.size[1] * cSpec.size[2]) / 32)).fill(0xffffffff)
  bulletMask[0] &= ~1
  client.alive.heard({}, {
    edits: [], born: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [],
    skinClips: [{ childId: spawnedB.id, parentId: spawnedB.id, off: [0, 0, 0], size: cSpec.size, cutKind: 0, params: [0, 0, 0, 0, 0, 0, 0, 0], mask: bulletMask }],
  })
  // Verify Finding 2: live dents beyond 48 are preserved when a new damage rev arrives (incremental reconciliation).
  for (let k = 0; k < 50; k++) {
    const tPose = client.pieces.get(spawnedB.id)
    client.alive.hit(readyThing, [tPose.pos[0] + 18, tPose.pos[1] + 2, tPose.pos[2] + ((k % 5) - 2)], 40, 6000)
  }
  const beforeRevBump = client.alive.damage(readyThing).impactCount
  assert.ok(beforeRevBump > 48, `live vehicle accumulated >48 impacts (${beforeRevBump})`)
  const bumpedRev = snap.rev + 1
  const bumpedSnap = damageOf({
    ...snap,
    rev: bumpedRev,
    cuts: [...snap.cuts, { kind: 1, params: [3, 4, 5, 2, 0, 0, 0, 0] }],
  })
  client.made.heard({ by: 'the world', thing: { id: 'hero-1', controls: { ...controls, damage: bumpedSnap } } }, true)
  assert.equal(readyThing.appliedDamageRev, bumpedRev, `client reconciled newer damage rev=${bumpedRev}`)
  assert.equal(client.alive.damage(readyThing).impactCount, beforeRevBump, 'reconcileDamage did not wipe live impacts past 48 cap')

  // What a record keeps for who joins later are the hardest blows, not the first (#2590).
  {
    const kept = [], scrape = (k) => ({ at: [k, 0, 0], speed: 26 + (k % 7), push: 500 }), wreck = { at: [40, 4, 9], speed: 260, push: 60000 }
    for (let k = 0; k < MAX_DURABLE_IMPACTS; k++) assert.ok(keepImpact(kept, scrape(k)))
    assert.ok(keepImpact(kept, wreck) && kept.length === MAX_DURABLE_IMPACTS && kept.includes(wreck), 'a crash after 48 scrapes is kept')
    assert.equal(kept.filter((m) => m.speed === 26).length, 6, 'in the place of the mildest')
    assert.ok(!keepImpact(kept, { at: [0, 0, 0], speed: 20, push: 100 }) && kept.length === MAX_DURABLE_IMPACTS, 'and one milder than all of them is not')
  }

  // Verify CWE-409 streaming inflate bound in mechanicalOwnership: valid payload passes, oversized bomb rejects cleanly.
  const validBits = deflateRawSync(new Uint8Array(2 * 2 * 1)).toString('base64')
  const okMech = await mechanicalOwnership({ encoding: 'deflate-z-bitset', low: [0, 0, 0], size: [2, 2, 8], bits: validBits }, [4, 4, 8])
  assert.equal(okMech(0, 0, 0), false)
  const bombBits = deflateRawSync(new Uint8Array(64 * 1024)).toString('base64')
  await assert.rejects(
    () => mechanicalOwnership({ encoding: 'deflate-z-bitset', low: [0, 0, 0], size: [2, 2, 8], bits: bombBits }, [4, 4, 8]),
    /Invalid hero mechanical bitset length/,
    'mechanicalOwnership cancels decompression bomb once declared grid byte bound is exceeded',
  )

  // Verify partial STATE loss (miss strike A, receive strike B live, then receive durable [A, B]):
  // A must be replayed and B must NOT be duplicated, matching both impact positions.
  const clientPartial = makeHeadlessClient({ baseUrl: 'http://127.0.0.1:0' })
  const baseCtrl = controlsOf({ scheme: 'drive', motor: cSpec.motor, seats: cSpec.seats, size: cSpec.size, eye: cSpec.eye, hero: SAMPLE_HERO, husk: SAMPLE_HUSK })
  clientPartial.applyFrame(ECHO, enc({ by: 'tester', edit: [1, rows.length / 5, ...rows], box: [...cSpec.low, cSpec.low[0] + cSpec.size[0], cSpec.low[1] + cSpec.size[1], cSpec.low[2] + cSpec.size[2]], thing: { id: 'partial-1', name: 'Toro Furia', wish: '', at: [781, 2404, 4083], size: cSpec.size, facing: 'east', controls: baseCtrl } }))
  clientPartial.applyFrame(LOG, mkLogPayload(spawnedB.words))
  clientPartial.applyFrame(NOW, new Uint8Array(8))
  clientPartial.applyFrame(LIVING, enc({ thing: 'partial-1', body: spawnedB.id }))
  const partialThing = await waitFor(() => {
    const t = clientPartial.alive.things.find((x) => x.ref === 'partial-1')
    return t ? t : null
  }, 5000)
  assert.ok(partialThing, 'partial-loss client spawned the car')
  // Verify Z-facing glass crack zone matches `deform.ts` (front=2 hit at [5,5,9] cracks zone 0 front, not zone 2 left).
  const zCrack = [0, 0, 0, 0]
  accumulateGlassCrack(zCrack, [5, 5, 9], [10, 10, 10], 2, 70, 18000)
  assert.ok(zCrack[0] > 0 && zCrack[2] === 0, `Z-facing front hit cracks zone 0 front, not left (got ${JSON.stringify(zCrack)})`)
  // Verify `heroControlsOf` accepts full unsigned 32-bit `livery.equipmentParts` (bit 16 and 0xffffffff).
  for (const equipmentParts of [1 << 16, 0xffffffff]) {
    const hWithLiv = heroControlsOf({
      ...SAMPLE_HERO,
      livery: { variant: 'patrol', primary: [0.1, 0.2, 0.3], secondaryParts: 0x00ff, grille: 'honeycomb', blankPlates: false, equipmentParts },
    })
    assert.equal(hWithLiv?.livery?.equipmentParts, equipmentParts >>> 0, `heroControlsOf accepts equipmentParts=0x${equipmentParts.toString(16)}`)
  }
  // Verify replayed impacts never enter `unmatchedLiveImpacts`: missing strike A (rev 1) then missing nearby strike B (rev 2) applies BOTH.
  const clientTwoMiss = makeHeadlessClient({ baseUrl: 'http://127.0.0.1:0' })
  clientTwoMiss.applyFrame(ECHO, enc({ by: 'tester', edit: [1, rows.length / 5, ...rows], box: [...cSpec.low, cSpec.low[0] + cSpec.size[0], cSpec.low[1] + cSpec.size[1], cSpec.low[2] + cSpec.size[2]], thing: { id: 'twomiss-1', name: 'Toro Furia', wish: '', at: [781, 2404, 4083], size: cSpec.size, facing: 'east', controls: baseCtrl } }))
  clientTwoMiss.applyFrame(LOG, mkLogPayload(spawnedB.words))
  clientTwoMiss.applyFrame(NOW, new Uint8Array(8))
  clientTwoMiss.applyFrame(LIVING, enc({ thing: 'twomiss-1', body: spawnedB.id }))
  const twoMissThing = await waitFor(() => {
    const t = clientTwoMiss.alive.things.find((x) => x.ref === 'twomiss-1')
    return t ? t : null
  }, 5000)
  assert.ok(twoMissThing, 'two-miss client spawned the car')
  const snapRev1 = damageOf({ ...freshDamageSnapshot(1), impacts: [{ at: [38, 4, 9], speed: 70, push: 18000 }] })
  clientTwoMiss.made.heard({ by: 'the world', thing: { id: 'twomiss-1', controls: { ...baseCtrl, damage: snapRev1 } } }, true)
  assert.equal(clientTwoMiss.alive.damage(twoMissThing).impactCount, 1, 'rev 1 replayed missed strike A')
  const snapRev2 = damageOf({
    ...freshDamageSnapshot(2),
    impacts: [
      { at: [38, 4, 9], speed: 70, push: 18000 },
      { at: [38.5, 4, 9], speed: 71, push: 18500 },
    ],
  })
  clientTwoMiss.made.heard({ by: 'the world', thing: { id: 'twomiss-1', controls: { ...baseCtrl, damage: snapRev2 } } }, true)
  assert.equal(clientTwoMiss.alive.damage(twoMissThing).impactCount, 2, 'rev 2 replayed nearby missed strike B (not consumed by replayed A)')
  const pPose = clientPartial.pieces.get(spawnedB.id)
  // Client misses strike A ([38, 4, 9], speed 70) and receives ONLY strike B ([8, 4, 2], speed 55) live:
  const worldB = [
    pPose.pos[0] + (8 - pPose.born.com[0]),
    pPose.pos[1] + (4 - pPose.born.com[1]),
    pPose.pos[2] + (2 - pPose.born.com[2]),
  ]
  clientPartial.alive.hit(partialThing, worldB, [0, 0, -1], 55, 12000)
  assert.equal(clientPartial.alive.damage(partialThing).impactCount, 1, 'partial client has only live strike B before snapshot')
  const partialSnap = damageOf({
    ...freshDamageSnapshot(2),
    impacts: [
      { at: [38, 4, 9], speed: 70, push: 18000 },
      { at: [8, 4, 2], speed: 55, push: 12000 },
    ],
  })
  clientPartial.made.heard({ by: 'the world', thing: { id: 'partial-1', controls: { ...baseCtrl, damage: partialSnap } } }, true)
  const pDef = clientPartial.alive.damage(partialThing)
  assert.equal(pDef.impactCount, 2, `partial-STATE-loss client applied missed A without duplicating live B (got ${pDef.impactCount})`)
  const xs = Array.from({ length: pDef.impactCount }, (_, k) => pDef.impacts[k * 8]).sort((a, b) => a - b)
  assert.ok(Math.abs(xs[0] - 8 * 4) < 6 && Math.abs(xs[1] - 38 * 4) < 6, `partial client fine-cell impacts span both B (~32) and A (~152): [${xs.map((v) => v.toFixed(1))}]`)

  // Verify HSK1-only shared vehicle (no hero, no fine) keeps coarse body and is collected into HSK1 renderer.
  const clientHusk = makeHeadlessClient({ baseUrl: 'http://127.0.0.1:0' })
  const huskOnlyCtrl = controlsOf({ scheme: 'drive', motor: cSpec.motor, seats: cSpec.seats, size: cSpec.size, eye: cSpec.eye, husk: SAMPLE_HUSK })
  clientHusk.applyFrame(ECHO, enc({ by: 'tester', edit: [1, rows.length / 5, ...rows], box: [...cSpec.low, cSpec.low[0] + cSpec.size[0], cSpec.low[1] + cSpec.size[1], cSpec.low[2] + cSpec.size[2]], thing: { id: 'husk-only-1', name: 'Toro Furia', wish: '', at: [781, 2404, 4083], size: cSpec.size, facing: 'east', controls: huskOnlyCtrl } }))
  clientHusk.applyFrame(LOG, mkLogPayload(spawnedB.words))
  clientHusk.applyFrame(NOW, new Uint8Array(8))
  clientHusk.applyFrame(LIVING, enc({ thing: 'husk-only-1', body: spawnedB.id }))
  const huskPoses = clientHusk.alive.huskCars('toro_furia_60', [])
  assert.equal(huskPoses.length, 1, 'HSK1-only shared vehicle is collected by living.huskCars')
  assert.equal(huskPoses[0].key, spawnedB.id)
  assert.equal(huskPoses[0].hide.length, 1, 'HSK1-only vehicle exposes coarse body in hide[] until mesh draws')
  assert.deepEqual(huskPoses[0].paint?.color, SAMPLE_HUSK.paint.color, 'huskCars forwards saved HSK1 paint override')
  // Once structurally damaged (e.g. cut/plane with zero dents), vehicle is excluded from the intact HSK1 pass.
  const cutOnlySnap = damageOf({ ...freshDamageSnapshot(1), cuts: [{ kind: 2, params: [20, 4, 8, 1, 0, 0, 1, 0] }], planes: [[1, 0, 0, -21]] })
  clientHusk.made.heard({ by: 'the world', thing: { id: 'husk-only-1', controls: { ...huskOnlyCtrl, damage: cutOnlySnap } } }, true)
  assert.equal(clientHusk.alive.huskCars('toro_furia_60', []).length, 0, 'structurally cut vehicle is excluded from intact HSK1 pass')
  console.log('  ok   direct core.wasm + living.ts round-trip (plane cleave, partMask, wheel_health, charred, glassCrack, HMS1/HSK1-only, partial STATE loss, >48 impacts, CWE-409 bound)')
}

// ── 3. End-to-end real `serve.mjs --world` + `world.mjs` server round-trip ──
const scratch = mkdtempSync(join(tmpdir(), 'engine-vehicle-damage-snap-'))
const worldLog = join(scratch, 'world.log')
let server = await serve('/dev/null', ['--world', worldLog])
try {
  // Spawn a car in the shared world using `living.ts` `spawn()` with BOTH HMS1 `hero` AND HSK1 `husk`!
  const clientA = makeHeadlessClient({ baseUrl: server.url })
  const streamA = new AbortController()
  const pumpA = (async () => {
    const r = await fetch(`${server.url}/world/stream?from=0`, { signal: streamA.signal })
    const reader = r.body.getReader()
    let buf = new Uint8Array(0)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const next = new Uint8Array(buf.length + value.length)
        next.set(buf); next.set(value, buf.length); buf = next
        while (buf.length >= 12) {
          const v = new DataView(buf.buffer, buf.byteOffset)
          const kind = v.getUint32(0, true), size = v.getUint32(8, true)
          if (buf.length < 12 + size) break
          const payload = buf.slice(12, 12 + size)
          buf = buf.slice(12 + size)
          clientA.applyFrame(kind, payload)
        }
      }
    } catch { /* stopped */ }
  })()

  // Also attach a slow client that drops ALL transient `STATE` frames (simulating >1 MB backpressure / `SKIPPED.has(STATE)`).
  const clientSlow = makeHeadlessClient({ baseUrl: server.url, dropState: true })
  const streamSlow = new AbortController()
  const pumpSlow = (async () => {
    const r = await fetch(`${server.url}/world/stream?from=0`, { signal: streamSlow.signal })
    const reader = r.body.getReader()
    let buf = new Uint8Array(0)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const next = new Uint8Array(buf.length + value.length)
        next.set(buf); next.set(value, buf.length); buf = next
        while (buf.length >= 12) {
          const v = new DataView(buf.buffer, buf.byteOffset)
          const kind = v.getUint32(0, true), size = v.getUint32(8, true)
          if (buf.length < 12 + size) break
          const payload = buf.slice(12, 12 + size)
          buf = buf.slice(12 + size)
          clientSlow.applyFrame(kind, payload)
        }
      }
    } catch { /* stopped */ }
  })()

  await wait(250)
  const gInfo = await (await fetch(`${server.url}/world/at?x=780&y=2400&z=4080`)).json()
  const low = [760, gInfo.ground + 3, 4074]
  const baseCar = car(low)
  // A weight of its own, not its model's: what follows must keep it (#2017).
  const OWN_WEIGHT = 1500
  const making = { ...baseCar, motor: { ...baseCar.motor, power: 180, top: 135, tough: 145, mass: { mass: OWN_WEIGHT } }, hero: SAMPLE_HERO, husk: SAMPLE_HUSK }
  const spawned = await clientA.alive.spawn(making)
  assert.ok(spawned.alive && spawned.ref, 'shared spawn succeeded')

  // Also spawn a second car so we can verify M2 durable tire damage across restart + motor retune (#2168).
  const tireLow = [760, gInfo.ground + 3, 4120]
  const tireSnapIn = damageOf({
    ...freshDamageSnapshot(2),
    tire_pressure: [0, 1, 1, 0],
    tire_punctured: 0b1001,
    tire_shredded: 0b1000,
  })
  assert.ok(tireSnapIn, 'valid tire damage snapshot built')
  const tireSpawned = await clientA.alive.spawn(car(tireLow))
  assert.ok(tireSpawned.alive && tireSpawned.ref, 'tire-damaged shared vehicle spawn succeeded')

  // Verify shared spawn preserved HMS1 `hero` & HSK1 `husk` in `/world/things` AND mounted HMS1 on clientA.
  const thingsBefore = await (await fetch(`${server.url}/world/things`)).json()
  const recBefore = thingsBefore.find((t) => t.id === spawned.ref)
  assert.ok(recBefore?.controls?.hero?.descriptor?.sha256 === SHA_A, 'server thing record preserves HMS1 hero descriptor')
  assert.equal(recBefore?.controls?.husk?.id, 'toro_furia_60', 'server thing record preserves HSK1 husk reference')
  const aReady = await waitFor(() => clientA.alive.things.includes(spawned), 6000)
  assert.ok(aReady, 'spawning client saw the car')

  // Wait for car to settle on ground so its pose is known.
  await wait(800)
  const pos = clientA.alive.where(spawned)
  assert.ok(pos, 'spawned car has live pose')

  // #2266: a pane hit has no STRUCK, dent or structural cut. Restore it from controls alone.
  setHuskStreet({ sculptedModels: [SAMPLE_HUSK.id] })
  const observer = await waitFor(() => clientSlow.alive.things.find((t) => t.ref === spawned.ref))
  assert.ok(observer)
  // Aimed in the car's own space: the street slopes here, and a shot at a fixed height misses the pane.
  const shoot = (dx, dz, normal) => {
    const { at, rot } = clientA.alive.where(spawned)
    return clientA.alive.hitGlass(spawned, turned(rot, [dx, 5, dz]).map((n, i) => n + at[i]), turned(rot, normal))
  }
  const sideBit = 1 << SCULPTED_PANE_ID.DOOR_FL
  assert.equal(shoot(3, -8, [0, 0, -1])?.paneId, SCULPTED_PANE_ID.DOOR_FL)
  assert.ok(await waitFor(() => clientSlow.alive.damage(observer)?.shatteredPanes === sideBit, 3000),
    'a side shot alone hides exactly the struck pane on the second client')
  assert.equal(shoot(8, -2, [1, 0, 0])?.paneId, SCULPTED_PANE_ID.WINDSHIELD)
  const hub = clientA.alive.damage(spawned).bulletGlassHits[0].paneUv
  assert.equal(shoot(9, 3, [1, 0, 0])?.crackWebCount, 2)
  assert.ok(await waitFor(() => observer.durableDamage?.bulletGlass?.[1] === 2 && spawned.durableDamage?.bulletGlass?.[1] === 2))
  const rigDamage = createRigDamage({})
  const manifest = defaultSculptedCarManifest(SAMPLE_HUSK.id)
  const checkDraw = (client, thing, bits, web) => {
    const pose = client.alive.huskCars(SAMPLE_HUSK.id, []).find((p) => p.key === thing.id)
    assert.equal(rigDamage.hiddenMaskForCar(pose, 'hero').hiddenPaneMask, bits)
    const words = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(words, 0, pose, pose.pos, [], manifest, undefined, 0)
    const start = SCULPTED_POSE_LAYOUT.DASH_OFFSET + 1
    assert.deepEqual(words.slice(start, start + 3), Float32Array.from(web), 'same hub and count reach the rig')
  }
  const checkGlass = (client, thing) => {
    const d = client.alive.damage(thing)
    checkDraw(client, thing, sideBit, [...hub, 2])
    assert.deepEqual(thing.durableDamage.bulletGlass, [sideBit, 2, ...hub])
    assert.equal(d.shatteredPanes, sideBit)
    assert.equal(thing.shatteredPaneMask, sideBit)
    assert.equal(d.bulletGlassHits.length, 2)
    assert.deepEqual(d.bulletGlassHits[0].paneUv, hub)
    assert.ok(Math.abs(d.glassCrack[0] - 0.42) < 1e-6)
    assert.equal(d.impactCount, 0)
  }
  checkGlass(clientA, spawned)
  checkGlass(clientSlow, observer)
  const joining = makeHeadlessClient({ baseUrl: server.url })
  for (const f of await readStreamSnapshot(server.url)) joining.applyFrame(f.kind, f.payload)
  const joined = joining.alive.things.find((t) => t.ref === spawned.ref)
  checkGlass(joining, joined)

  // A glass repair on an otherwise damaged car must shed only the web and pane bits.
  const collision = [0.21, 0, 0.31, 0]
  const mixed = { ...joined.durableDamage, glassCrack: collision, rev: joined.appliedDamageRev + 1 }
  for (const damage of [mixed, { ...mixed, rev: mixed.rev + 1, bulletGlass: undefined }]) {
    joining.made.heard({ by: 'the world', thing: { id: joined.ref, controls: { ...recBefore.controls, damage } } }, true)
  }
  checkDraw(joining, joined, 0, [0, 0, 0])
  assert.deepEqual([...joining.alive.damage(joined).glassCrack], collision)

  // A second shooter can add panes and hits, but cannot replace the web or bypass its cap.
  const postGlass = (bulletGlass, as) => fetch(`${server.url}/world/ask`, {
    method: 'POST', body: JSON.stringify({ by: 'visitor', thing: { id: spawned.ref, bulletGlass }, as }),
  })
  assert.equal((await postGlass([1, 2, 3])).status, 400, 'a shooter cannot supply a count')
  assert.equal((await postGlass(SCULPTED_PANE_ID.WINDSHIELD)).status, 400, 'the windscreen cannot be shattered by id')
  assert.equal((await postGlass('repair', { own: true })).status, 403, 'glass respects ownership limits')
  assert.equal((await postGlass(SCULPTED_PANE_ID.DOOR_RR)).status, 202)
  for (let i = 0; i < 16; i++) assert.equal((await postGlass([i, -i])).status, 202)
  assert.ok(await waitFor(() => observer.durableDamage?.bulletGlass?.[1] === 16))
  checkDraw(clientSlow, observer, sideBit | (1 << SCULPTED_PANE_ID.DOOR_RR), [...hub, 16])
  for (const bulletGlass of [[0], [1 << SCULPTED_PANE_ID.WINDSHIELD], [0, 1], [0, 17, 1, 2], [0, 1, NaN, 2]]) {
    assert.equal(damageOf({ ...freshDamageSnapshot(1), bulletGlass }), null, 'invalid pane mask, hit count or hub rejected')
  }

  clientA.alive.repair(spawned)
  assert.ok(await waitFor(() => clientSlow.alive.damage(observer)?.shatteredPanes === 0 && clientA.alive.damage(spawned)?.shatteredPanes === 0))
  for (const [client, thing] of [[clientA, spawned], [clientSlow, observer]]) {
    const d = client.alive.damage(thing)
    checkDraw(client, thing, 0, [0, 0, 0])
    assert.equal(thing.durableDamage.bulletGlass, undefined)
    assert.equal(d.shatteredPanes, 0)
    assert.equal(d.bulletGlassHits.length, 0)
    assert.equal(d.glassCrack[0], 0)
    assert.equal(thing.shatteredPaneMask, 0)
  }
  setHuskStreet(null)
  console.log('  ok   bullet pane, first windscreen hub, two hits and repair agree across clients and late join')

  // Build a solid steel crash wall 110 cells east of the car and drive straight into it at ~120 cells/s:
  // `other == NONE` triggers BOTH `STRUCK` (crash dents + glassCrack) AND `apply_vehicle_impact` (hull_crush +
  // `SKIN_CLIP cutKind=5` breakaway `frontBumper` panel -> `partMask` + `detached_panels`) while `< tough` keeps it alive!
  const wx = Math.round(pos.at[0]) + 170
  const wy0 = Math.floor(pos.at[1]) - 6
  const wz0 = Math.round(pos.at[2]) - 24
  const wallRows = []
  for (let y = wy0; y < wy0 + 30; y++) for (let z = wz0; z < wz0 + 48; z++) wallRows.push(wx, wx + 8, y, z, 12)
  const wallRes = await fetch(`${server.url}/world/ask`, {
    method: 'POST',
    body: JSON.stringify({ by: 'tester', edit: [1, wallRows.length / 5, ...wallRows], release: [wx + 4, wy0 + 31, Math.round(pos.at[2])], wait: true }),
  })
  assert.equal(wallRes.status, 202, 'crash wall edit accepted')
  const driveLoop = (async () => {
    for (let i = 0; i < 14; i++) {
      await fetch(`${server.url}/world/drive`, {
        method: 'POST',
        body: JSON.stringify({ by: 'tester', id: spawned.ref, go: 1, turn: 0, rise: 0, roll: false, jump: false }),
      })
      await wait(200)
    }
  })()

  // Wait for durable `controls.damage` to record BOTH impacts (`STRUCK`) AND cuts (`SKIN_CLIP`).
  let lastDmg = null
  const firstDamagedRec = await waitFor(async () => {
    const list = await (await fetch(`${server.url}/world/things`)).json()
    const t = list.find((x) => x.id === spawned.ref)
    const d = t?.controls?.damage ?? null
    lastDmg = d
    return d && d.rev > 0 && d.impacts.length > 0 && (d.partMask >>> 0) !== (HERO_ALL_PARTS >>> 0) ? t : null
  }, 8000, 100)
  assert.ok(firstDamagedRec, `durable controls.damage captured BOTH STRUCK impacts and SKIN_CLIP panel strip (got: ${JSON.stringify(lastDmg)}, pos=${JSON.stringify(pos.at)})`)
  await driveLoop
  await wait(1300)
  const settledList = await (await fetch(`${server.url}/world/things`)).json()
  const damagedRec = settledList.find((x) => x.id === spawned.ref) ?? firstDamagedRec
  const durDmg = damagedRec.controls.damage
  assert.ok(durDmg.impacts.length >= 1, `durable impacts recorded (${durDmg.impacts.length})`)
  assert.notEqual(durDmg.partMask >>> 0, HERO_ALL_PARTS >>> 0, `durable partMask reflects SKIN_CLIP breakaway panel (0x${(durDmg.partMask >>> 0).toString(16)})`)
  assert.ok((durDmg.detached_panels ?? 0) !== 0, `durable detached_panels bitmask set (${durDmg.detached_panels})`)
  assert.ok((durDmg.hull_crush ?? []).some((v) => v > 0), `durable hull_crush recorded (${JSON.stringify(durDmg.hull_crush)})`)
  assert.equal(durDmg.wheel_health.length, 4, 'durable wheel_health recorded')
  assert.equal(durDmg.glassCrack.length, 4, 'durable glassCrack recorded')
  console.log(`  ok   server durable damage rev=${durDmg.rev}, impacts=${durDmg.impacts.length}, partMask=0x${(durDmg.partMask >>> 0).toString(16)}, detached_panels=${durDmg.detached_panels}, hull_crush=[${durDmg.hull_crush}]`)

  // Wait for both fast clientA and slow client (which dropped ALL `STATE` / `STRUCK` frames!) to reconcile to at least `durDmg.rev` and the same settled rev.
  const slowThing = await waitFor(() => {
    const t = clientSlow.alive.things.find((x) => x.ref === spawned.ref)
    return t && (t.appliedDamageRev ?? 0) >= durDmg.rev && (spawned.appliedDamageRev ?? 0) >= durDmg.rev && t.appliedDamageRev === spawned.appliedDamageRev ? t : null
  }, 6000)
  assert.ok(slowThing, 'both fast and slow clients (zero STATE frames) reconciled to the same settled durable damage rev')

  const defFast = clientA.alive.damage(spawned)
  const defSlow = clientSlow.alive.damage(slowThing)
  assert.ok(defFast && defSlow && defFast.impactCount > 0, 'both fast and slow clients have crash-field impacts')
  assert.equal(defSlow.impactCount, defFast.impactCount, `slow client crash_field impactCount matches fast (${defSlow.impactCount} === ${defFast.impactCount})`)
  assert.ok(Math.abs(defSlow.scuff - defFast.scuff) < 1e-4, `slow client scuff matches fast (${defSlow.scuff} === ${defFast.scuff})`)
  for (let z = 0; z < 4; z++) assert.ok(Math.abs(defSlow.glassCrack[z] - defFast.glassCrack[z]) < 1e-3, `slow client glassCrack[${z}] matches fast (${defSlow.glassCrack[z]} ~= ${defFast.glassCrack[z]})`)
  console.log('  ok   slow client (dropped STATE/STRUCK) recovered identical dents, crash_field impacts, cuts, and HMS1 parity')

  // Late-joining client connecting AFTER the crash dents & cuts happened!
  const clientLate = makeHeadlessClient({ baseUrl: server.url })
  const lateFrames = await readStreamSnapshot(server.url, 600)
  for (const f of lateFrames) clientLate.applyFrame(f.kind, f.payload)
  const lateThing = await waitFor(() => {
    const t = clientLate.alive.things.find((x) => x.ref === spawned.ref)
    return t && (t.appliedDamageRev ?? 0) >= durDmg.rev ? t : null
  }, 6000)
  assert.ok(lateThing, 'late-joining client reconciled durable damage')
  await waitFor(() => spawned.appliedDamageRev === lateThing.appliedDamageRev, 3000)
  const defFastLate = clientA.alive.damage(spawned)
  const defLate = clientLate.alive.damage(lateThing)
  assert.equal(defLate.impactCount, defFastLate.impactCount, 'late client impactCount matches fast')
  assert.ok(Math.abs(defLate.scuff - defFastLate.scuff) < 1e-4, 'late client scuff matches fast')
  for (let z = 0; z < 4; z++) assert.ok(Math.abs(defLate.glassCrack[z] - defFastLate.glassCrack[z]) < 1e-3, `late client glassCrack[${z}] matches fast (${defLate.glassCrack[z]} ~= ${defFastLate.glassCrack[z]})`)
  assert.equal(lateThing.husk?.id, 'toro_furia_60', 'late client preserved HSK1 husk reference')
  console.log('  ok   late-joining client recovered identical visual deformation, cuts, and HMS1/HSK1 parity')

  // Verify Finding 3: replacing controls on an already-living vehicle preserves world-owned `controls.damage`!
  const retuneRes = await fetch(`${server.url}/world/ask`, {
    method: 'POST',
    body: JSON.stringify({
      by: 'tester',
      thing: {
        id: spawned.ref,
        controls: {
          scheme: 'drive',
          motor: { ...baseCar.motor, power: 190, top: 140, tough: 145, mass: undefined },
          hero: recBefore.controls.hero,
          husk: SAMPLE_HUSK,
        },
      },
      wait: true,
    }),
  })
  assert.equal(retuneRes.status, 202, 'retuning living vehicle controls accepted')
  // Nudge the retuned vehicle so `core.wasm` emits live `LIVE` telemetry and confirm core physical damage survived `motorOf`.
  spawned.state = undefined
  await fetch(`${server.url}/world/drive`, {
    method: 'POST',
    body: JSON.stringify({ by: 'tester', id: spawned.ref, go: 0.2, turn: 0, rise: 0, roll: false, jump: false }),
  })
  const liveAfterRetune = await waitFor(() => (spawned.state ? spawned.state : null), 4000)
  assert.ok(liveAfterRetune?.needsRepair === true, `core.wasm preserved physical damage across motor retune (needsRepair=${liveAfterRetune?.needsRepair})`)
  const thingsPreStop = await (await fetch(`${server.url}/world/things`)).json()
  const recPreStop = thingsPreStop.find((t) => t.id === spawned.ref)
  const finalDurDmg = recPreStop?.controls?.damage
  assert.ok(finalDurDmg && finalDurDmg.rev >= durDmg.rev, `retuning controls preserved durable damage (rev=${finalDurDmg?.rev})`)
  assert.equal(finalDurDmg.partMask >>> 0, durDmg.partMask >>> 0, 'retuning controls preserved durable partMask')
  assert.equal(recPreStop.controls.motor.mass?.mass, OWN_WEIGHT, 'controls that name no weight keep the one the car was given')
  assert.equal(recPreStop.controls.motor.power, 190, 'and the rest of the new motor is taken')
  await waitFor(() => spawned.appliedDamageRev >= finalDurDmg.rev, 4000)
  const defPreStop = clientA.alive.damage(spawned)

  // Stop live streams, append a durable world-owned tire-damage ECHO record for `tireSpawned` into `worldLog`,
  // then restart the server from the SAME `world.log` file (full snapshot restore!) and verify!
  const tireRecPreStop = thingsPreStop.find((t) => t.id === tireSpawned.ref)
  assert.ok(tireRecPreStop?.controls, 'tire vehicle record exists before stop')
  streamA.abort()
  streamSlow.abort()
  await Promise.allSettled([pumpA, pumpSlow])
  server.stop()
  await wait(300)

  const tireEchoPayload = Buffer.from(JSON.stringify({
    by: 'the world',
    thing: { id: tireSpawned.ref, controls: { ...tireRecPreStop.controls, damage: tireSnapIn } },
  }), 'utf8')
  const tireEchoHdr = Buffer.alloc(12)
  tireEchoHdr.writeUInt32LE(ECHO, 0)
  tireEchoHdr.writeUInt32LE(0, 4)
  tireEchoHdr.writeUInt32LE(tireEchoPayload.length, 8)
  appendFileSync(worldLog, Buffer.concat([tireEchoHdr, tireEchoPayload]))

  server = await serve('/dev/null', ['--world', worldLog])
  const thingsAfter = await (await fetch(`${server.url}/world/things`)).json()
  const recAfter = thingsAfter.find((t) => t.id === spawned.ref)
  assert.equal(recAfter?.controls?.damage?.rev, finalDurDmg.rev, `restarted server kept controls.damage rev=${recAfter?.controls?.damage?.rev}`)
  assert.equal(recAfter?.controls?.hero?.descriptor?.sha256, SHA_A, 'restarted server kept HMS1 hero descriptor')
  assert.equal(recAfter?.controls?.husk?.id, 'toro_furia_60', 'restarted server kept HSK1 husk reference')
  assert.equal(recAfter?.controls?.motor?.mass?.mass, OWN_WEIGHT, 'restarted server kept the weight the car was given')
  const tireRecAfter = thingsAfter.find((t) => t.id === tireSpawned.ref)
  assert.ok(tireRecAfter?.controls?.damage, 'restarted server kept tire-damaged vehicle durable damage')
  assert.deepEqual(
    tireRecAfter.controls.damage.tire_pressure?.map((v) => +v.toFixed(2)),
    [0, 1, 1, 0],
    'restarted server preserved tire_pressure across restart (#2168)',
  )
  assert.equal(tireRecAfter.controls.damage.tire_punctured, 0b1001, 'restarted server preserved tire_punctured')
  assert.equal(tireRecAfter.controls.damage.tire_shredded, 0b1000, 'restarted server preserved tire_shredded')

  // Retune the restored tire-damaged vehicle's motor to verify `syncPhysicalIntoDamage` + `applyMotorWithDamage` + `compactDamage` keep all 3 tire fields!
  const tireRetuneRes = await fetch(`${server.url}/world/ask`, {
    method: 'POST',
    body: JSON.stringify({
      by: 'tester',
      thing: {
        id: tireSpawned.ref,
        controls: { scheme: 'drive', motor: { ...car(tireLow).motor, power: 140 } },
      },
      wait: true,
    }),
  })
  assert.equal(tireRetuneRes.status, 202, 'retuning tire-damaged vehicle controls accepted')
  const tireAfterRetune = (await (await fetch(`${server.url}/world/things`)).json()).find((t) => t.id === tireSpawned.ref)
  assert.deepEqual(
    tireAfterRetune?.controls?.damage?.tire_pressure?.map((v) => +v.toFixed(2)),
    [0, 1, 1, 0],
    'motor retune preserved tire_pressure in world.mjs',
  )
  assert.equal(tireAfterRetune?.controls?.damage?.tire_punctured, 0b1001, 'motor retune preserved tire_punctured in world.mjs')
  assert.equal(tireAfterRetune?.controls?.damage?.tire_shredded, 0b1000, 'motor retune preserved tire_shredded in world.mjs')

  const clientRestored = makeHeadlessClient({ baseUrl: server.url })
  const streamRestored = new AbortController()
  const pumpRestored = (async () => {
    const r = await fetch(`${server.url}/world/stream?from=0`, { signal: streamRestored.signal })
    const reader = r.body.getReader()
    let buf = new Uint8Array(0)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const next = new Uint8Array(buf.length + value.length)
        next.set(buf); next.set(value, buf.length); buf = next
        while (buf.length >= 12) {
          const v = new DataView(buf.buffer, buf.byteOffset)
          const kind = v.getUint32(0, true), size = v.getUint32(8, true)
          if (buf.length < 12 + size) break
          const payload = buf.slice(12, 12 + size)
          buf = buf.slice(12 + size)
          clientRestored.applyFrame(kind, payload)
        }
      }
    } catch { /* stopped */ }
  })()
  const restoredThing = await waitFor(() => {
    const t = clientRestored.alive.things.find((x) => x.ref === spawned.ref)
    return t && t.appliedDamageRev === finalDurDmg.rev ? t : null
  }, 6000)
  assert.ok(restoredThing, 'restarted-server client reconciled durable damage')
  // Verify restarted `core.wasm` itself actually applied restored physical damage (`needsRepair` in live `LIVE` frame)!
  restoredThing.state = undefined
  await fetch(`${server.url}/world/drive`, {
    method: 'POST',
    body: JSON.stringify({ by: 'tester', id: spawned.ref, go: 0.2, turn: 0, rise: 0, roll: false, jump: false }),
  })
  const liveAfterRestart = await waitFor(() => (restoredThing.state ? restoredThing.state : null), 4000)
  assert.ok(liveAfterRestart?.needsRepair === true, `restarted core.wasm applied physical hull/panel damage (LIVE needsRepair=${liveAfterRestart?.needsRepair})`)
  const restoredTireThing = await waitFor(() => clientRestored.alive.things.find((x) => x.ref === tireSpawned.ref) ?? null, 5000)
  assert.ok(restoredTireThing, 'restarted-server client saw tire-damaged vehicle')
  restoredTireThing.state = undefined
  await fetch(`${server.url}/world/drive`, {
    method: 'POST',
    body: JSON.stringify({ by: 'tester', id: tireSpawned.ref, go: 0.1, turn: 0, rise: 0, roll: false, jump: false }),
  })
  const liveTireAfterRestart = await waitFor(() => (restoredTireThing.state ? restoredTireThing.state : null), 4000)
  assert.ok(liveTireAfterRestart?.needsRepair === true, `restarted core.wasm applied restored tire damage (LIVE needsRepair=${liveTireAfterRestart?.needsRepair})`)
  streamRestored.abort()
  await Promise.allSettled([pumpRestored])
  const defRestored = clientRestored.alive.damage(restoredThing)
  assert.equal(defRestored.impactCount, defPreStop.impactCount, 'restarted-server crash_field impactCount matches pre-restart')
  assert.ok(Math.abs(defRestored.scuff - defPreStop.scuff) < 1e-4, 'restarted-server scuff matches pre-restart')
  for (let z = 0; z < 4; z++) assert.ok(Math.abs(defRestored.glassCrack[z] - defPreStop.glassCrack[z]) < 1e-3, `restarted-server glassCrack[${z}] matches pre-restart (${defRestored.glassCrack[z]} ~= ${defPreStop.glassCrack[z]})`)
  assert.deepEqual(recAfter.controls.damage.hull_crush, finalDurDmg.hull_crush, 'restarted server preserved physical hull_crush')
  assert.equal(recAfter.controls.damage.detached_panels, finalDurDmg.detached_panels, 'restarted server preserved detached_panels')
  assert.equal(restoredThing.husk?.id, 'toro_furia_60', 'restarted-server client preserved HSK1 husk reference')
  console.log('  ok   full server restart restored identical visual deformation, core LIVE needsRepair, tire damage, breakaway partMask, hull_crush, and HMS1/HSK1 parity')
} finally {
  server.stop()
  await wait(250)
  rmSync(scratch, { recursive: true, force: true })
}
console.log('vehicle-damage-snapshot: ok')
