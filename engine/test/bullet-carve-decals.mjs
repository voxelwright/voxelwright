// Headless regression suite for #862 (Combat Phase 3A):
//   1. Real `core.wasm` dynamic-body bullet carving: shooting a woken vehicle/frame shatters its
//      GLASS window & LAMP without carving adjacent STEEL, emits MAT_GLASS DUST + carved BORN,
//      and chips dynamic WOOD props while kicking them with bounded velocity.
//   2. `pillars-loop.ts`: a blast carves the fog and leaves the marks to world-marks.ts, and makes nobody near it a body
//      that is not drawn (#1405).
//   3. `world-marks.ts` (#2590): bullet, rocket, blast, laser and tyre marks (`DecalRingBuffer`), a laser's on the wall
//      and never in mid-air, and the game's own files calling each one.
//   5. Static voxel bullet chip emits material-scaled DUST (`amount >= 2`, preserving #861
//      single-cell glass-break sound trigger `amount >= 1`).
//
// Run: node engine/test/bullet-carve-decals.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DECAL_FACE_MASK_ALL, DecalRingBuffer } from '../page/decals.ts'
import { rows } from '../page/edits.ts'
import { createPillarsLoop } from '../page/pillars-loop.ts'
import { createWorldMarks, moveWorldMarks, worldMarks } from '../page/world-marks.ts'
import { BONE, POSE_TAG, RAGDOLL_MODE, packPoseWords } from '../page/ragdoll-bridge.ts'
import { RagdollLiveController } from '../page/ragdoll-live.ts'
import { read } from '../page/told.ts'

const failures = []
const check = (cond, msg) => {
  if (cond) {
    console.log(`  ok   ${msg}`)
  } else {
    console.error(`  FAIL ${msg}`)
    failures.push(msg)
  }
}

const wasmBytes = await readFile(new URL('../page/core.wasm', import.meta.url))
async function freshCore() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  return instance.exports
}

function readTold(core, count) {
  return read(new Uint32Array(core.memory.buffer, core.bodies_words(), count))
}

// ── 1. Real core.wasm dynamic-body bullet carving ───────────────────────────
console.log('1. Real core.wasm dynamic-body bullet carving (GLASS window shatter, STEEL preserved, WOOD chip + kick)')
{
  const core = await freshCore()
  const X = 700
  const Z = 4060
  const baseY = core.ground_at(X, Z) + 25

  // Spawn a 10x6x6 hollow STEEL frame with a 6x3 GLASS window on the -Z face and a LAMP cell.
  const sx = 10, sy = 6, sz = 6
  const total = sx * sy * sz
  const ptr = core.edits_room(total)
  const buf = new Int32Array(core.memory.buffer, ptr, total)
  let origCells = 0
  let origGlass = 0
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const border = x === 0 || x === sx - 1 || y === 0 || y === sy - 1 || z === 0 || z === sz - 1
        let k = 0
        if (border) {
          if (z === 0 && x >= 2 && x < 8 && y >= 2 && y < 5) {
            k = 11 // GLASS
            origGlass++
          } else if (z === 0 && x === 1 && y === 1) {
            k = 15 // LAMP
          } else {
            k = 12 // STEEL
          }
          origCells++
        }
        buf[x + sx * (z + sz * y)] = k
      }
    }
  }
  const spawnWords = core.living_spawn(sx, sy, sz, X, baseY, Z, 0)
  const carId = core.living_last()
  check(carId > 0 && spawnWords > 0 && origGlass === 18, `spawned vehicle-like dynamic body id=${carId} (${origCells} cells, ${origGlass} GLASS)`)

  // Fire a 5.56mm rifle bullet straight into the center of the GLASS window.
  const pid = core.ballistics_fire(1, X + 5.5, baseY + 3.5, Z - 12, 0, 0, 1)
  check(pid > 0, `fired 5.56mm rifle round pid=${pid} into dynamic-body window`)

  const advWords = core.bodies_advance(1 / 60)
  const told = readTold(core, advWords)
  const carvedBorn = told.born.find((b) => b.id === carId && b.carved)
  const glassDust = told.dust.filter((d) => (d.kind & 15) === 11 && d.amount >= 1)
  check(Boolean(carvedBorn), `dynamic body re-emitted carved BORN record (id=${carId})`)
  check(
    Boolean(carvedBorn) && carvedBorn.cells < origCells - 4 && carvedBorn.cells >= origCells - origGlass,
    `rifle shot shattered multiple GLASS cells without eating STEEL (${origCells} -> ${carvedBorn?.cells ?? 'none'} cells)`,
  )
  check(glassDust.length >= 1, `shattered window emitted MAT_GLASS DUST record (count=${glassDust.length}, amount=${glassDust[0]?.amount ?? 0})`)

  // Spawn a light dynamic WOOD sphere via bodies_throw and shoot it with a 5.56mm rifle bullet.
  const woodX = X + 35, woodY = baseY + 10, woodZ = Z + 10
  const throwWords = core.bodies_throw(woodX, woodY, woodZ, 0, 0, 0, 2, 10)
  const throwTold = readTold(core, throwWords)
  const woodBorn = throwTold.born[0]
  check(Boolean(woodBorn) && woodBorn.cells > 10, `spawned dynamic WOOD prop id=${woodBorn?.id} (${woodBorn?.cells} cells)`)

  core.ballistics_fire(1, woodX, woodY, woodZ - 12, 0, 0, 1)
  const woodAdv = readTold(core, core.bodies_advance(1 / 60))
  const woodCarved = woodAdv.born.find((b) => b.id === woodBorn.id)
  const woodDust = woodAdv.dust.filter((d) => (d.kind & 15) === 10 && d.amount >= 1)
  const woodMove = woodAdv.moves.find((m) => m.id === woodBorn.id)
  check(Boolean(woodCarved) && woodCarved.cells < woodBorn.cells, `rifle bullet chipped WOOD prop (${woodBorn.cells} -> ${woodCarved?.cells ?? 'none'} cells)`)
  check(woodDust.length >= 1, `chipped WOOD prop emitted MAT_WOOD DUST (amount=${woodDust[0]?.amount ?? 0})`)
  check(Boolean(woodMove) && woodMove.pos[2] > woodZ + 0.05 && woodMove.pos[2] < woodZ + 2.0, `WOOD prop received crisp bounded kick along +Z (z=${woodMove?.pos[2]?.toFixed(2)}, start=${woodZ})`)
}

// ── 2. Static voxel chip emits material-scaled DUST (keeping #861 >= 1 intact) ─
console.log('2. Static voxel bullet chip emits material-scaled DUST')
{
  const core = await freshCore()
  const X = 720, Z = 4080
  const y = core.ground_at(X, Z) + 12
  // Place a static GLASS cell at (X + 10, y, Z) via `edits.ts::rows` + `world_edit`.
  const edit = rows([X + 10, X + 11, y, Z, 11], [X + 10, y, Z, X + 11, y + 1, Z + 1])
  const ptr = core.edits_room(edit.words.length)
  new Int32Array(core.memory.buffer, ptr, edit.words.length).set(edit.words)
  core.world_edit(-1)
  core.ballistics_fire(1, X + 2, y + 0.5, Z + 0.5, 1, 0, 0)
  const told = readTold(core, core.bodies_advance(1 / 60))
  const glassChip = told.dust.find((d) => (d.kind & 15) === 11)
  check(Boolean(glassChip) && glassChip.amount >= 2, `static GLASS VoxelChip emitted scaled MAT_GLASS DUST (amount=${glassChip?.amount ?? 0})`)
}

// ── 3. pillars-loop.ts: a blast's fog, and no marks of its own ─────────────
console.log('3. pillars-loop.ts blast')
{
  // Minimal DOM stub for headless Node execution of `createPillarsUi` inside `createPillarsLoop`.
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      id: '',
      textContent: '',
      innerHTML: '',
      value: '',
      type: '',
      hidden: false,
      disabled: false,
      open: false,
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      children: [],
      appendChild(c) { this.children.push(c); return c },
      append(...cs) { this.children.push(...cs) },
      remove() {},
      replaceChildren(...cs) { this.children = [...cs] },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      showModal() { this.open = true },
      close() { this.open = false },
    }
    return el
  }
  const prevDoc = globalThis.document
  globalThis.document = {
    body: makeEl('body'),
    head: makeEl('head'),
    activeElement: null,
    createElement: makeEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  try {
  const ring = new DecalRingBuffer(64)
  const added = []
  const decalSystem = {
    get count() { return ring.count },
    ring,
    add(input) {
      added.push(input)
      return ring.add(input)
    },
    sync() { return ring.count },
    clear() { ring.clear(); added.length = 0 },
  }
  const fogWakes = []
  let resetHook = null
  // Two people 10 m from where the blast will be: one on their feet, and one who lies there.
  const bodies = [], covered = [], ragdolls = new RagdollLiveController()
  const limbs = {
    ragdollSpawn: (feet) => bodies.push(feet), ragdollHit: () => true, ragdollEnableReflexes: () => true,
    ragdollBlastCover: (id) => { covered.push(id); return true },
  }
  const near = [{ seed: 1, at: [400, 0, 50], yaw: 0 }, { seed: 2, at: [300, 0, 150], yaw: 0 }]
  await ragdolls.onHitOrBlast(2, near[1].at, [900, 0, 0], BONE.Chest, limbs)
  const lies = packPoseWords({ id: 1, bones: Array(13).fill([0.5, 0.5, -0.5, 0.5]), pelvisPos: [300, 2, 150], missingLimbs: 0, mode: RAGDOLL_MODE.FullRagdoll })
  ragdolls.ingestPoses(read(Uint32Array.of(POSE_TAG, lies.length, ...lies)).poses)
  const loop = createPillarsLoop({
    gpu: { device: {}, format: 'bgra8unorm' },
    world: { done: () => [], onPillarEvents: null },
    march: {
      lookTheme: 'natural',
      motionBlur: 0,
      dof: null,
      frameInterp: false,
      cameraCut: false,
      rain: 0,
      day: 1,
      lights: 0,
      screen: { up: 0 },
      decalSystem,
      voxelBvh: null,
      voxelizer: null,
      setLookTheme: (t) => t,
      setReducedMotion() {},
      setMotionBlur() {},
      setDof() {},
      setFrameInterp() {},
      setOrographicFog() {},
      setSdfSculpt() {},
      setHoverHighlight() {},
      setSkylineRadiance() {},
      setWaterCaustics() {},
      setPortalTargets() {},
      setTimeBubbles() {},
      setExternalPasses() {},
      pushFogWake(w) { fogWakes.push(w) },
      pickVis0: async () => null,
      ensureDecalSystem: async () => decalSystem,
    },
    core: { world_kind: () => 0, ground_at: () => 0 },
    hud: { notice() {} },
    staff: { held: false, hoverHit: null, gun: null, pickVisibility: null, onGunCast: null },
    alive: { riding: null, inside: false, telemetry: null, where: () => null },
    moving: new Map(),
    smoke: { smokeGrid: null, glint() {}, dust() {} },
    debris: { spark() {}, burst() {} },
    water: { poolBounds: { active: false }, columns: 0 },
    ragdolls,
    limbs,
    folkSeen: new Map(near.map((p) => [p.seed, p])),
    pose: { x: 0, y: 20, z: 0, yaw: 0, pitch: 0 },
    tempo: { rate: 1 },
    query: new URLSearchParams(),
    phone: false,
    bayOn: false,
    far: null,
    view: () => ({ eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    canvasSize: () => [1280, 720],
    getEars: () => null,
    getCarPlay: () => null,
    getFlames: () => new Float32Array(0),
    getPortalToggle: () => null,
    jumpEye() {},
    make() {},
    applySnapshotEdits() {},
    flagsNow: () => 0,
    resetTemporal() {},
    onReset(fn) { resetHook = fn },
  })

  // A blast's wake is this module's; the soot under it is the marks' (below), stamped once and not by both.
  loop.onBlast([300, 10, 50], 14)
  check(fogWakes.length === 1 && added.length === 0, `onBlast carves the fog and stamps no mark of its own (wakes ${fogWakes.length}, marks ${added.length})`)
  for (let k = 0; k < 8; k++) await Promise.resolve()
  check(bodies.length === 1 && ragdolls.activeCount === 1, `a blast makes nobody on their feet a body that is never drawn (${bodies.length - 1} made)`)
  check(covered.join() === '1', `and who lies near it covers themselves (${covered})`)
  assert.equal(typeof resetHook, 'function')
  resetHook()
  loop.dispose()
  } finally {
    globalThis.document = prevDoc
  }
}

// ── 4. World marks: what the game calls for a round, a rocket, a blast, a laser and a tyre ──
console.log('4. World marks (engine/page/world-marks.ts)')
{
  const ring = new DecalRingBuffer(64), added = []
  const decals = { ring, get count() { return ring.count }, add(input) { added.push(input); return ring.add(input) }, clear() { ring.clear(); added.length = 0 } }
  let made = null, asked = 0, t = 1000
  const march = { get decalSystem() { return made }, async ensureDecalSystem() { asked++; await null; return (made = decals) } }
  const marks = createWorldMarks(march, () => t)
  const last = () => added[added.length - 1]

  // The first marks come before there is a decal system: one is made, and none of them is lost.
  marks.bullet([100, 20, 50], [0, 0, -1], 7, 1)
  marks.bullet([105, 20, 50], [0, 0, -1], 12, 2)
  marks.bullet([108, 20, 50], [0, 0, -1], 'wood', 1)
  await new Promise((r) => setTimeout(r, 0))
  check(asked === 1 && added.map((d) => d.kind).join() === 'concreteSpall,metalSlag,woodSplinter', `the first rounds make one decal system and all three marks land (${asked}: ${added.map((d) => d.kind)})`)
  check(added[1].halfWidth > added[0].halfWidth && added[1].emissive > added[0].emissive, `a .50 in steel is wider and hotter than a 5.56 in concrete (${added[1].halfWidth} > ${added[0].halfWidth})`)
  for (const m of [11, 5, 13, 'glass', 'water', 'leaves', 'flesh', 'headshot']) marks.bullet([110, 20, 50], [0, 0, -1], m, 1)
  check(added.length === 3, `glass, water, leaves and people keep no hole (${added.length} marks)`)

  marks.rocket([140, 25, 50], [0, 0, -1], 12)
  check(last().kind === 'scorch' && last().normal[2] === -1 && last().faceMask === DECAL_FACE_MASK_ALL && last().halfWidth >= 15, `a rocket's soot is on the wall it hit (n=${last().normal}, w=${last().halfWidth})`)
  marks.blast([300, 10, 50], 14)
  check(last().kind === 'scorch' && last().normal[1] === 1 && last().halfWidth >= 14, `a blast's soot is under it (n=${last().normal}, w=${last().halfWidth})`)

  // From a muzzle 100 cells off the wall the burn is on the wall (z = 50), never in mid-air (z = 100).
  marks.laser([200, 20, 150], [200, 20, 50], [0, 0, 1])
  check(last().kind === 'laserBurn' && Math.abs(last().position[2] - 50) < 0.01, `a laser burns the wall and not the air (z=${last().position[2]})`)
  t += 50
  marks.laser([200, 20, 150], [203, 20, 50], [0, 0, 1])
  check(added.length === 6, 'a laser held on a wall stamps a piece every 110 ms, not every frame')
  t += 75
  marks.laser([200, 20, 150], [206, 20, 50], [0, 0, 1])
  check(Math.abs(last().position[0] - 203) < 0.01 && last().halfWidth >= 4 && last().tangent[0] === 1, `a sweep along one wall is one trench (x=${last().position[0]}, half ${last().halfWidth})`)

  const before = ring.count
  marks.rubber({ from: [10, 0, 10], to: [22, 0, 10], slip: 0.5, strength: 0.6 })
  marks.rubber({ from: [10, 0, 10], to: [22, 0, 10], slip: 0.5, strength: 0.6 })
  check(ring.count === before + 1, 'rubber laid twice on one line is one mark')
  marks.clear()
  check(ring.count === 0, 'a reset takes every mark away')
  check(worldMarks(march) === worldMarks(march), 'everybody who asks for a marcher\'s marks gets the same ones')
  // A device loss brings a new marcher; a world reset while the first decals are still being made takes the waiting marks too.
  const marcher = () => { const m = { ring: new DecalRingBuffer(), decalSystem: null }; let there; const made = new Promise((r) => { there = r }); m.ensureDecalSystem = () => made; m.arrive = () => { m.decalSystem = { ring: m.ring, add: (d) => m.ring.add(d), clear: () => m.ring.clear() }; there() }; return m }
  const lost = marcher(), next = marcher()
  worldMarks(lost).blast([10, 5, 10], 8)
  worldMarks(lost).clear()
  worldMarks(lost).blast([40, 5, 10], 8)
  lost.arrive(); await new Promise((r) => setTimeout(r, 0))
  check(lost.ring.count === 1, `a mark made before a reset does not land after it (${lost.ring.count} of the one made since)`)
  next.arrive(); moveWorldMarks(lost, next)
  worldMarks(lost).bullet([12, 5, 10], [0, 1, 0], 7); await new Promise((r) => setTimeout(r, 0))
  check(next.ring.count === 1 && worldMarks(lost) === worldMarks(next), 'after a device loss everybody marks the marcher that is drawn')
}

if (failures.length > 0) {
  console.error(`\nbullet-carve-decals: ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('bullet-carve-decals: all checks passed')
