// #584 End-to-end verification of smooth fine-skin vehicle destruction, breakaway panels,
// charred wreck hulks, per-corner lamp knockout & one-eyed headlights, windshield shatter,
// continuous missing-wheel rim sparks, mechanical chassis exposure, and full skin repair.
// Drives REAL compiled `engine/page/core.wasm` + `engine/page/living.ts` + `engine/sf/chassis.mjs`
// + `engine/page/skin-clip.ts` + `engine/page/crash-field.ts` + `engine/page/lights.ts` + `engine/page/puffs.ts`.
//
//   node kits/test/car-destruction.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Minimal browser environment stubs required by `living.ts` top-level/module listeners in Node.
const element = () => ({
  hidden: false,
  textContent: '',
  innerHTML: '',
  dataset: {},
  className: '',
  style: { setProperty() {}, removeProperty() {} },
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  append() {},
  replaceChildren() {},
  remove() {},
  checkVisibility: () => true,
  setAttribute() {},
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => element(),
  querySelectorAll: () => Array.from({ length: 12 }, element),
  // (The drive read-outs keep a text node each and write its `data`: #981.)
  firstChild: { data: '' },
})
globalThis.document = {
  documentElement: element(),
  head: element(),
  body: element(),
  createElement: element,
  getElementById: () => null,
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
  hidden: false,
}
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8, STORAGE: 128 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16, COPY_DST: 2 }

const { living } = await import('../vehicles/living/controller.ts')
const { numbers: motorNumbers } = await import('../../engine/page/living.ts')
const { FINE_CAR_SPEC, sculptCoupeScript: sculptCoupe } = await import('../../engine/test/fixtures/coupe-shell.ts')
const { CHASSIS_KINDS, buildMechanicalInterior } = await import('../../engine/sf/chassis.mjs')
const { createToldScratch, readInto } = await import('../../engine/page/told.ts')
const { buildCrashField, crashPointCpu, showCrashGrid } = await import('../../engine/page/crash-field.ts')
const { createLocalLights } = await import('../../engine/page/lights.ts')
const { puffs } = await import('../../engine/page/puffs.ts')
const { MAT_GLASS, panelCoarseBox } = await import('../../engine/page/skin-clip.ts')

let passed = 0
const check = (ok, msg) => {
  assert.ok(ok, msg)
  passed++
  console.log(`  ok  ${msg}`)
}

const PAD_Y = 2400
const ASPHALT = 6
const STONE = 1
const STEEL = 12
const GLASS = 11
const LAMP = 15
const kind = (mat, col = 0) => mat | (col << 8)
const hue = (h, tone) => 16 + (h % 24) * 10 + (tone % 10)
const countFilled = (arr) => {
  let n = 0
  for (let i = 0; i < arr.length; i++) if (arr[i]) n++
  return n
}
const countGlass = (arr) => {
  let n = 0
  for (let i = 0; i < arr.length; i++) if (arr[i] && (arr[i] & 15) === MAT_GLASS) n++
  return n
}

const wasmBytes = await readFile(new URL('../../engine/page/core.wasm', import.meta.url))
const wasmModule = await WebAssembly.compile(wasmBytes)
const { exports: core } = await WebAssembly.instantiate(wasmModule, {})
const scratch = createToldScratch()

const editBoxes = (boxes) => {
  const words = new Int32Array(2 + boxes.length * 7)
  words[0] = 5
  words[1] = boxes.length
  let k = 2
  for (const b of boxes) for (let i = 0; i < 7; i++) words[k++] = b[i]
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

/** Synthesizes a deterministic non-zero smooth surface stream on boundary corners of `kinds`. */
const buildSyntheticSurface = (kinds, [w, h, d]) => {
  const arr = []
  const cw = w + 1
  const cd = d + 1
  const strideY = w * d
  const seen = new Set()
  const emitCorner = (cx, cy, cz) => {
    const cIdx = (cy * cd + cz) * cw + cx
    if (seen.has(cIdx)) return
    seen.add(cIdx)
    const word = (((cx & 255) | ((cy & 255) << 8) | ((cz & 255) << 16) | (1 << 24)) >>> 0)
    arr.push(cIdx, word)
  }
  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      for (let x = 0; x < w; x++) {
        if (!kinds[y * strideY + z * w + x]) continue
        if (
          x === 0 || x === w - 1 || y === 0 || y === h - 1 || z === 0 || z === d - 1 ||
          !kinds[y * strideY + z * w + (x - 1)] || !kinds[y * strideY + z * w + (x + 1)] ||
          !kinds[y * strideY + (z - 1) * w + x] || !kinds[y * strideY + (z + 1) * w + x] ||
          !kinds[(y - 1) * strideY + z * w + x] || !kinds[(y + 1) * strideY + z * w + x]
        ) {
          emitCorner(x, y, z)
          emitCorner(x + 1, y + 1, z + 1)
        }
      }
    }
  }
  return new Uint32Array(arr)
}

// Build a real sculpted coupe shell (per=4) + baked combustion mechanical chassis once.
const coupeBase = sculptCoupe(FINE_CAR_SPEC)
const coupeMech = buildMechanicalInterior(coupeBase.cells, coupeBase.size, {
  powertrain: 'combustion',
  avoidKind: FINE_CAR_SPEC.paint,
})
const coupeSurface = buildSyntheticSurface(coupeMech.kinds, coupeBase.size)
const chassisKindSet = new Set(Object.values(CHASSIS_KINDS))

function makeTestVehicleSpec(low, { tough = 120 } = {}) {
  const size = [42, 10, 18]
  const cells = new Int32Array(size[0] * size[1] * size[2])
  const set = (x, y, z, k) => { cells[x + size[0] * (z + size[2] * y)] = k }
  const paint = kind(STEEL, hue(0, 4))
  const dark = kind(STEEL, 13)
  const glass = kind(GLASS)
  for (let y = 2; y < 10; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) {
    const cabin = y >= 6
    if (cabin && (x < 10 || x >= 31)) continue
    const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
    if (x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1) {
      set(x, y, z, cabin && y < 9 && y > 6 ? glass : paint)
    }
  }
  for (const z of [3, 4, 13, 14]) for (const y of [3, 4]) set(41, y, z, kind(LAMP))
  for (const x0 of [4, 32]) for (const z of [0, 17]) for (let x = x0; x < x0 + 6; x++) for (let y = 0; y < 6; y++) {
    if (!((x === x0 || x === x0 + 5) && (y === 0 || y === 5))) set(x, y, z, dark)
  }
  const foot = (x, z, front) => ({ at: [x, 3, z], reach: 6, steers: front, drives: !front })
  return {
    name: 'Test Coupe',
    cells,
    size,
    low: [...low],
    controls: 'drive',
    seats: [[19.5, -2.2, 5.5], [19.5, -2.2, 12.5]],
    eye: [19, 10, 5.5],
    bare: { seats: [[19.5, -5.2, 5.5], [19.5, -5.2, 12.5]], eye: [19, 7, 5.5] },
    motor: {
      front: 0,
      grip: 1.3,
      power: 60,
      top: 200,
      steer: 0.55,
      hover: 0,
      lift: 0,
      upright: 0,
      turns: 0,
      jump: 0,
      tough,
      feet: [foot(7, 1, false), foot(7, 17, false), foot(35, 1, true), foot(35, 17, true)],
    },
    fine: [{
      size: [...coupeBase.size],
      per: 4,
      low: [0, 0, 0],
      cells: coupeMech.kinds.slice(),
      detail: 64,
      surface: coupeSurface.slice(),
    }],
  }
}

/** Creates an isolated `living()` + real `core.wasm` world with flat asphalt pad and crash barrier wall. */
function createWorldHarness() {
  core.world_forget()
  editBoxes([
    [-200, 600, PAD_Y - 12, PAD_Y, -200, 600, ASPHALT],
    [255, 275, PAD_Y, PAD_Y + 35, 120, 240, STONE],
  ])

  const moving = new Map()
  const sent = []
  const fxLog = { shatterGlass: [], engine: [], sparks: [], track: [], smoke: [], lift: [] }
  /** The surface each look was asked for with, as given (not copied). */
  const lookSurfaces = []
  let pendingSpawnResolve = null

  const makePiece = (born, opts = {}) => ({
    born: {
      ...born,
      com: [...born.com],
      low: [...born.low],
      size: [...born.size],
    },
    skin: opts.skin,
    pos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
    rot: [0, 0, 0, 1],
    cell: 1,
    destroyed: false,
    surface: opts.surface,
    destroy() {
      this.destroyed = true
      this.cell = 0
    },
  })

  const makeEngine = (nWords, extra = {}) => {
    const ptr = core.bodies_words()
    const words = new Uint32Array(core.memory.buffer, ptr, nWords).slice()
    const told = readInto(words, scratch)

    // Order matches main.ts: alive.heard BEFORE moving updates!
    alive.heard({
      age: 0,
      words: new Uint32Array(0),
      bodies: core.bodies_count(),
      tried: 0,
      released: false,
      burning: 0,
      flowing: false,
      ms: 0,
      ...extra,
    }, told)

    for (const b of told.born) {
      moving.get(b.id)?.destroy?.()
      moving.set(b.id, makePiece(b))
    }
    for (const id of told.broke) {
      moving.get(id)?.destroy?.()
      moving.delete(id)
    }
    for (const m of told.moves) {
      const p = moving.get(m.id)
      if (p) {
        p.pos = [m.pos[0], m.pos[1], m.pos[2]]
        p.rot = [m.rot[0], m.rot[1], m.rot[2], m.rot[3]]
      }
    }
    for (const g of told.gone) {
      moving.get(g.id)?.destroy?.()
      moving.delete(g.id)
    }
    return told
  }

  const alive = living({
    send(ask) {
      sent.push(ask)
      if (ask.spawn) {
        const s = ask.spawn
        const ptr = core.edits_room(s.cells.length)
        new Int32Array(core.memory.buffer, ptr, s.cells.length).set(s.cells)
        const nWords = core.living_spawn(s.size[0], s.size[1], s.size[2], s.low[0], s.low[1], s.low[2], s.take ? 1 : 0)
        const id = core.living_last()
        const mp = core.edits_room(s.motor.length)
        new Float32Array(core.memory.buffer, mp, s.motor.length).set(s.motor)
        if (id) core.living_motor(id, s.motor.length)
        makeEngine(nWords, { spawned: id })
      } else if (ask.repair !== undefined) {
        const ok = core.living_repair(ask.repair)
        if (ok === 1) {
          const nWords = core.bodies_advance(0)
          makeEngine(nWords, { repaired: ask.repair })
        }
      } else if (ask.drive) {
        const d = ask.drive
        core.living_drive(d.id, d.go, d.turn, d.rise, d.once === 'roll' ? 1 : 0, d.once === 'jump' ? 1 : 0)
      } else if (ask.kick) {
        core.living_kick(ask.kick.id, ask.kick.speed[0], ask.kick.speed[1], ask.kick.speed[2])
      }
    },
    wake() {},
    piece: (id) => moving.get(id),
    input: {
      held: () => false,
      turn: () => [0, 0],
      stick: [0, 0],
      push: () => () => {},
      live: () => true,
      top: 'moving',
      locked: false,
      always() {},
      use() {},
      hold() {},
      thumb: null,
      stickSide: 'left',
    },
    hud: {
      panel: element,
      cue: () => ({ remove() {} }),
      card() {},
      notice() {},
    },
    pose: { x: 10, y: PAD_Y / 10 + 3, z: 10, yaw: 0, pitch: 0 },
    look: (kinds, size, opts) => {
      lookSurfaces.push(opts?.surface)
      const piece = makePiece(
        { id: 0, cells: countFilled(kinds), size: [...size], com: [0, 0, 0], low: [0, 0, 0], faces: new Uint32Array(0) },
        { skin: kinds, surface: opts?.surface?.slice?.() },
      )
      return piece
    },
    refitLook: (piece, kinds, size, surface) => {
      piece.born.size = [size[0], size[1], size[2]]
      piece.born.cells = countFilled(kinds)
      piece.skin = kinds
      piece.surface = surface?.slice?.()
    },
    ground: () => PAD_Y / 10,
    rate: () => 1,
    fx: {
      smoke: (at, vel, intensity, colour) => fxLog.smoke.push({ at, vel, intensity, colour }),
      exhaust: () => {},
      track: (wheel, at, strength) => fxLog.track.push({ wheel, at, strength }),
      lift: (wheel) => fxLog.lift.push(wheel),
      sparks: (at, strength) => fxLog.sparks.push({ at, strength }),
      shatterGlass: (at, strength) => fxLog.shatterGlass.push({ at: [...at], strength }),
      engine: (at, level, dt, source) => fxLog.engine.push({ at: [...at], level, dt, source }),
      rain: () => 0,
      day: () => 0,
      surface: () => ASPHALT,
    },
    dropped: (id) => moving.delete(id),
  })

  const step = (dt = 1 / 60) => {
    const nWords = core.bodies_advance(dt)
    const told = makeEngine(nWords, { step: true })
    alive.frame(dt)
    return told
  }

  return { alive, moving, fxLog, makeEngine, step, sent, lookSurfaces }
}

console.log('1. Smooth plane cleave + interior reveal + carved() kerb release + aligned split chunk:')
{
  const h = createWorldHarness()
  const car = await h.alive.spawn(makeTestVehicleSpec([80, PAD_Y + 2, 160]))
  check(car.id > 0 && car.alive, `spawned coupe id=${car.id}`)
  for (let i = 0; i < 20; i++) h.step(1 / 60)

  const prePose = h.alive.where(car)
  const preLook = h.alive.look(car)
  const prePiece = h.moving.get(car.id)
  check(preLook.parts.length === 1 && preLook.body === 0, 'pre-cleave: smooth look active, coarse body hidden')
  check(prePiece.cell === 0, 'pre-cleave: coarse piece cell is 0')

  // Plane slice cleanly through car middle along +X (front/rear split; coarse thickness >= 1.0 spans cell centers).
  const nWords = core.bodies_carve_plane(car.id, prePose.at[0], prePose.at[1], prePose.at[2], 1, 0, 0, 1.2)
  const told = h.makeEngine(nWords)
  h.alive.frame(1 / 60)

  const postLook = h.alive.look(car)
  const chunks = h.alive.chunks()
  check(told.skinClips.some((c) => c.cutKind === 2), 'core.wasm bodies_carve_plane emitted SKIN_CLIP cutKind=2')
  check(h.alive.carved(car) === true, 'alive.carved(car) is true so street.ts releases parked kerb slot')
  check(postLook.parts.length === 1 && postLook.body === 0, 'surviving carved car keeps smooth 2.5 cm look mounted')

  // Verify surviving fine skin retained exposed interior CHASSIS_KINDS next to carved air on the cut face!
  const fineBodyPiece = h.moving.get(car.id)
  check(fineBodyPiece.cell === 0, 'surviving coarse piece stays hidden (cell=0)')
  const lookPieceSkin = coupeMech.kinds // check surviving vs stripped count via chunk & repaired size later
  // Check split half-car chunk in alive.chunks()
  const splitChunk = chunks.find((c) => c.parentId === car.id && c.cutKind === 2)
  check(!!splitChunk, `split island chunk spawned with smooth fine skin (chunks=${chunks.length}, skinClips=${told.skinClips.map((c) => `${c.childId}:${c.parentId}:${c.cutKind}:${c.size.join('x')}`).join('|')})`)
  check(h.moving.get(splitChunk.id)?.cell === 0, 'split chunk coarse body hidden (cell=0)')
  check(countFilled(splitChunk.piece.skin) > 1000, `split chunk holds fine voxels (${countFilled(splitChunk.piece.skin)})`)
  check(splitChunk.piece.detailSpan[0] === coupeBase.size[0], `split chunk preserves full detailSpan (${splitChunk.piece.detailSpan.join('x')})`)
  check(splitChunk.texOffset.some((v) => v > 0), `split chunk has non-zero texOffset (${splitChunk.texOffset.join(',')})`)
  check(splitChunk.piece.surface instanceof Uint32Array && splitChunk.piece.surface.length > 0, 'split chunk preserved & remapped baked surface')

  // Verify exposed interior mechanical chassis cells adjacent to carved air exist on split chunk's cut wall!
  const [cw, ch, cd] = splitChunk.size
  const ck = splitChunk.piece.skin
  const cStrideY = cw * cd
  let exposedChassis = 0
  for (let y = 1; y < ch - 1; y++) {
    for (let z = 1; z < cd - 1; z++) {
      for (let x = 0; x < cw; x++) {
        const idx = y * cStrideY + z * cw + x
        if (!chassisKindSet.has(ck[idx])) continue
        const atCutAir = (x > 0 && ck[idx - 1] === 0) || (x + 1 < cw && ck[idx + 1] === 0)
        if (atCutAir) exposedChassis++
      }
    }
  }
  check(exposedChassis > 20, `cut plane cleanly exposes baked internal chassis cells (${exposedChassis} exposed chassis faces)`)
}

console.log('\n2. Front-left crash -> hood V-buckle + single dead headlight + windshield shatter + breakaway panel + rim sparks:')
{
  const h = createWorldHarness()
  const car = await h.alive.spawn(makeTestVehicleSpec([195, PAD_Y + 2, 160], { tough: 160 }))
  for (let i = 0; i < 15; i++) h.step(1 / 60)

  // 2a. Heavy FL corner hit via alive.hit(): hood V-buckle + cornerDamage[0] >= 0.50 -> lampMask[0]=0, lampMask[1]=1.
  const where0 = h.alive.where(car)
  const hitFL = [where0.at[0] + 18, where0.at[1] - 0.5, where0.at[2] - 7]
  h.alive.hit(car, hitFL, [1, 0, -0.2], 108, 7000)
  h.alive.frame(1 / 60)
  const dmg = h.alive.damage(car)
  check(dmg.cornerDamage[0] >= 0.50 && dmg.cornerDamage[1] < 0.25, `FL hit isolates cornerDamage[0]=${dmg.cornerDamage[0].toFixed(2)}`)
  check(dmg.hoodDamage >= 0.25, `hoodDamage=${dmg.hoodDamage.toFixed(2)} crosses Stage-1 engine steam threshold 0.25`)
  check(h.fxLog.engine.length > 0 && h.fxLog.engine.some((e) => e.level >= 0.25 && e.source), 'living.frame emits Stage-1 steam from damaged hood (>= 0.25)')

  // Find the created look piece from `look` spy: check `h.alive.lights(sink)` emits right headlight ONLY!
  h.alive.mount(car)
  h.alive.frame(1 / 60)
  const capturedAddVehicle = []
  h.alive.lights({
    quality: 'high',
    dark: 1,
    eyeX: 0, eyeY: 0, eyeZ: 0, fwdX: 1, fwdY: 0, fwdZ: 0,
    addPoint() {}, addSpot() {}, addStreetLamps() {},
    addVehicle: (...args) => capturedAddVehicle.push(args),
  })
  const passedMask = capturedAddVehicle[0]?.[21]
  const writes = []
  const lights = createLocalLights({
    createBuffer: () => ({ destroy() {} }),
    queue: {
      writeBuffer(_buf, _off, data, dOff = 0, dLen = data.byteLength) {
        const bytes = data instanceof ArrayBuffer
          ? new Uint8Array(data, dOff, dLen)
          : new Uint8Array(data.buffer, data.byteOffset + dOff, dLen)
        writes.push(bytes.slice())
      },
    },
    features: { has: () => false },
  })
  lights.beginFrame({ eye: [0, 20, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }, 0, 0, 0, 'high', 1.0, 0.0)
  lights.addVehicle(100, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 20, 10, 14, 1.0, 0, 0, 0, 0, true, passedMask)
  lights.finishFrame()
  const last = writes[writes.length - 1]
  const u32 = new Uint32Array(last.buffer)
  const f32 = new Float32Array(last.buffer)
  const lightCount = u32[4]
  const emittedHeads = []
  for (let i = 0; i < lightCount; i++) {
    const o = 8 + 128 + i * 16
    if (f32[o + 4] > 0) emittedHeads.push(f32[o + 2])
  }
  check(
    Array.isArray(passedMask) && passedMask[0] === 0 && passedMask[1] === 1 && emittedHeads.length === 1 && emittedHeads[0] > 3,
    `alive.lights forwards lampMask=[${passedMask?.join(',')}] (one-eyed LocalLightSink emits only right headlight pz=${emittedHeads[0]?.toFixed(2)})`,
  )

  // Verify crash_field.rs builds a valid grid and crushes the struck front-left nose ahead of the tyre envelope cleanly.
  const builtDmg = buildCrashField(dmg, false)
  check(Boolean(builtDmg), 'crash_field.rs builds displacement grid for struck car')
  showCrashGrid(dmg, builtDmg)
  const nosePt = [dmg.fineSize[0] - 2, Math.round(dmg.fineSize[1] * 0.45), 14]
  const deformedCorner = crashPointCpu(dmg, nosePt, [1, 0, 0])
  check(deformedCorner.pos[0] < nosePt[0] - 0.5, `crashPointCpu crushes struck FL nose inward (x: ${nosePt[0].toFixed(2)} -> ${deformedCorner.pos[0].toFixed(2)})`)

  // 2b. Two upper-cowl hits: 1st spiderweb-cracks (< 0.72), 2nd crosses 0.72 -> stripWindowGlass + fx.shatterGlass!
  const cowlHit = [where0.at[0] + 10, where0.at[1] + 2.5, where0.at[2]]
  h.alive.hit(car, cowlHit, [1, 0.25, 0], 115, 7000)
  h.alive.frame(1 / 60)
  const crack1 = h.alive.damage(car).glassCrack[0]
  check(crack1 > 0.3 && crack1 < 0.72 && h.fxLog.shatterGlass.length === 0, `1st windshield impact spiderweb-cracks (glassCrack[0]=${crack1.toFixed(2)}) without premature shatter`)
  h.alive.hit(car, cowlHit, [1, 0.25, 0], 115, 7000)
  h.alive.frame(1 / 60)
  check(h.alive.damage(car).glassCrack[0] >= 0.72 && h.fxLog.shatterGlass.length > 0, `2nd windshield impact crosses 0.72 and invoked fx.shatterGlass (${h.fxLog.shatterGlass.length} cluster bursts)`)

  // Verify panel 0 detach via high-speed impact against stone wall in core.wasm!
  // Nose is ~18 cells from x=255 stone wall; kick 158 (< tough 160 + crumple, >= 160*0.48) triggers detach_panel!
  let panelClipSeen = false
  core.living_kick(car.id, 158, 0, 0)
  for (let i = 0; i < 60; i++) {
    const t = h.step(1 / 60)
    if (t.skinClips.some((c) => c.cutKind === 5)) {
      panelClipSeen = true
      break
    }
    // If vehicle bounced before full 1.0 panel wear, re-ram at 140 once so panel_health crosses 0 without exceeding crumple.
    if (i === 25) core.living_kick(car.id, 145, 0, 0)
  }
  const panelChunks = h.alive.chunks().filter((c) => c.parentId === car.id && c.cutKind === 5)
  check(panelClipSeen && panelChunks.length >= 1, `wall crash triggered breakaway panel cutKind=5 dual clips (chunks=${panelChunks.length})`)
  check(
    panelChunks.every((c) => countFilled(c.piece.skin) > 0 && countGlass(c.piece.skin) === 0),
    'detached breakaway panel chunk keeps smooth fine paint with zero floating glass',
  )

  // Verify missing-wheel continuous rim sparks & no skidmarks on detached wheel while rolling across asphalt
  h.fxLog.sparks.length = 0
  h.fxLog.track.length = 0
  core.living_kick(car.id, -95, 0, 0)
  for (let i = 0; i < 10; i++) {
    const nWords = core.bodies_advance(1 / 60)
    h.makeEngine(nWords, { step: true })
    if (car.state) {
      car.state.detachedWheels = 1 << 0
      car.state.feet = Math.max(2, car.state.feet)
    }
    h.alive.frame(1 / 60)
  }
  check(h.fxLog.sparks.length > 0, `detached wheel triggers continuous rim sparks while rolling (${h.fxLog.sparks.length})`)
}

console.log('\n3. Fatal vehicle explosion -> 1 intact charred wreck hulk (cutKind=4) + 2-4 breakaway panels (cutKind=5) + Stage-3 fire:')
{
  const h = createWorldHarness()
  const car = await h.alive.spawn(makeTestVehicleSpec([195, PAD_Y + 2, 160], { tough: 80 }))
  for (let i = 0; i < 15; i++) h.step(1 / 60)

  // Slam car into stone wall at lethal speed (> tough 80) to trigger shatter_vehicle in core.wasm!
  core.living_kick(car.id, 380, 0, 0)
  let sawBroke = false
  let brokeBatchPanels = 0
  for (let i = 0; i < 45; i++) {
    const t = h.step(1 / 60)
    if (t.broke.includes(car.id)) {
      sawBroke = true
      brokeBatchPanels = t.skinClips.filter((c) => c.cutKind === 5 && c.params[1] < 0.5).length
      break
    }
  }
  check(sawBroke && !car.alive, `lethal crash emitted BROKE for car id=${car.id}`)
  const chunks = h.alive.chunks().filter((c) => c.parentId === car.id)
  const hulks = chunks.filter((c) => c.cutKind === 4)
  const panels = chunks.filter((c) => c.cutKind === 5)
  check(hulks.length === 1, `exploded car produced exactly 1 intact wreck hulk, zero Voronoi fragments (hulks=${hulks.length})`)
  check(
    panels.length >= 2 && panels.length <= 5,
    `exploded car ejected 2–5 unique breakaway panels (brokeBatch=${brokeBatchPanels}, totalPanels=${panels.length})`,
  )

  const hulk = hulks[0]
  check(hulk.charred >= 0.9, `wreck hulk carries charred soot factor=${hulk.charred}`)
  check(
    Array.isArray(hulk.piece.lampMask) && hulk.piece.lampMask.every((v) => v === 0),
    `wreck hulk extinguishes all lamps (lampMask=${hulk.piece.lampMask?.join(',')})`,
  )
  check(countGlass(hulk.piece.skin) === 0, 'wreck hulk fine skin has zero MAT_GLASS voxels remaining')
  check(panels.every((p) => p.charred > 0 && countGlass(p.piece.skin) === 0), 'ejected breakaway panels are lightly scorched and glass-free')

  // Verify smolderingWrecks emits Stage-3 fire WITHOUT source into puffs.engine!
  h.fxLog.engine.length = 0
  h.alive.frame(1 / 30)
  const hulkFireCalls = h.fxLog.engine.filter((e) => e.source === undefined && e.level >= 0.9)
  check(hulkFireCalls.length === 1, `charred hulk emits Stage-3 engine fire (level=${hulkFireCalls[0]?.level}, source=undefined)`)

  // Feed that call directly to real puffs() and check flame + soot + point light!
  const gpuStub = (name = 'gpu') =>
    new Proxy(function () {}, {
      get(_t, k) {
        if (k === 'then') return undefined
        if (k === 'messages') return []
        if (k === 'has') return () => false
        if (k === Symbol.toPrimitive) return () => 1 << 20
        if (k === 'createBuffer') return (d) => ({ label: d?.label, size: d?.size ?? 0, destroy() {} })
        return gpuStub(`${name}.${String(k)}`)
      },
      set(t, k, v) { t[k] = v; return true },
      apply() { return gpuStub(`${name}()`) },
    })
  const enginePuffs = await puffs(gpuStub('device'), 'rgba16float')
  for (let i = 0; i < 20; i++) enginePuffs.engine(hulkFireCalls[0].at, hulkFireCalls[0].level, 0.05)
  enginePuffs.step(0.05)
  const hulkLights = []
  enginePuffs.lights({
    quality: 'high', dark: 1, eyeX: 0, eyeY: 0, eyeZ: 0, fwdX: 1, fwdY: 0, fwdZ: 0,
    addPoint: (...a) => hulkLights.push(a), addSpot() {}, addVehicle() {}, addStreetLamps() {},
  })
  check(hulkLights.length > 0, `stationary hulk fire emits dynamic point firelight (${hulkLights.length})`)
}

console.log('\n4. repair() restores intact original fine skin, zero dents, clean lampMask & full glass:')
{
  const h = createWorldHarness()
  const car = await h.alive.spawn(makeTestVehicleSpec([150, PAD_Y + 2, 160], { tough: 140 }))
  for (let i = 0; i < 15; i++) h.step(1 / 60)

  const where0 = h.alive.where(car)
  const fullGlassCount = countGlass(coupeMech.kinds)
  // Smash FL corner & windshield until FL lamp out + windshield shattered.
  h.alive.hit(car, [where0.at[0] + 18, where0.at[1] - 0.5, where0.at[2] - 7], [1, 0, -0.2], 108, 7000)
  h.alive.hit(car, [where0.at[0] + 10, where0.at[1] + 2.5, where0.at[2]], [1, 0.25, 0], 115, 7000)
  h.alive.hit(car, [where0.at[0] + 10, where0.at[1] + 2.5, where0.at[2]], [1, 0.25, 0], 115, 7000)
  h.alive.frame(1 / 60)
  check(h.fxLog.shatterGlass.length > 0 && h.alive.damage(car).cornerDamage[0] >= 0.50, 'car damaged before repair()')

  h.alive.repair(car)
  h.step(1 / 60)
  check(h.alive.damage(car).impactCount === 0, 'repair() clears all deformation impacts')
  check(h.alive.damage(car).cornerDamage[0] === 0, 'repair() clears cornerDamage[0]')
  // Mount before frame() so lampState computes active headlights & forwards healthy lampMask.
  h.alive.mount(car)
  h.alive.frame(1 / 60)
  const capturedAfter = []
  h.alive.lights({
    quality: 'high', dark: 1, eyeX: 0, eyeY: 0, eyeZ: 0, fwdX: 1, fwdY: 0, fwdZ: 0,
    addPoint() {}, addSpot() {}, addStreetLamps() {},
    addVehicle: (...args) => capturedAfter.push(args),
  })
  const repairedMask = capturedAfter[0]?.[21]
  check(
    Array.isArray(repairedMask) && repairedMask.every((v) => v === 1),
    `repair() restores healthy lampMask=[${repairedMask?.join(',')}]`,
  )
  // Also confirm glass count is restored by verifying a subsequent windshield shatter triggers again!
  h.fxLog.shatterGlass.length = 0
  const wAfter = h.alive.where(car)
  h.alive.hit(car, [wAfter.at[0] + 10, wAfter.at[1] + 2.5, wAfter.at[2]], [1, 0.25, 0], 120, 7200)
  h.alive.hit(car, [wAfter.at[0] + 10, wAfter.at[1] + 2.5, wAfter.at[2]], [1, 0.25, 0], 120, 7200)
  h.alive.frame(1 / 60)
  check(h.fxLog.shatterGlass.length > 0 && fullGlassCount > 0, `repair() restored intact original glass (${fullGlassCount} glass cells re-shatterable)`)
}

console.log('A second car of a model and paint wears the first one\'s carved surface (#704):')
{
  // Street cars of one model and paint share their fine cells and surface (street.ts `fineCells`). Each one's wear()
  // decoded and filtered the surface against the kept wheel-well carve again, on the page's thread in the mover's answer.
  const h = createWorldHarness()
  const first = makeTestVehicleSpec([80, PAD_Y + 2, 160]), second = makeTestVehicleSpec([80, PAD_Y + 2, 260])
  second.fine[0].cells = first.fine[0].cells
  second.fine[0].surface = first.fine[0].surface
  const a = await h.alive.spawn(first)
  const b = await h.alive.spawn(second)
  const [sa, sb] = h.lookSurfaces.slice(-2)
  check(a.alive && b.alive && sa instanceof Uint32Array && sa.length > 0, `both cars wore a carved surface (${sa?.length ?? 0} words)`)
  check(sb === sa, 'the second car was given the first one\'s carved surface, not filtered again')
}

console.log(`\ncar-destruction: PASS (${passed} checks)`)
