// Headless regression suite for #862 (Combat Phase 3A):
//   1. Real `core.wasm` dynamic-body bullet carving: shooting a woken vehicle/frame shatters its
//      GLASS window & LAMP without carving adjacent STEEL, emits MAT_GLASS DUST + carved BORN,
//      and chips dynamic WOOD props while kicking them with bounded velocity.
//   2. `pillars-loop.ts` persistent bullet-impact, rocket-scorch, blast, and laser-burn decals
//      via `stampWorldDecal` (`DecalRingBuffer`), including verifying `onLaserHit` stamps on the
//      wall surface (never mid-air) and connects sweeping hits into continuous burn trenches.
//   3. Static voxel bullet chip emits material-scaled DUST (`amount >= 2`, preserving #861
//      single-cell glass-break sound trigger `amount >= 1`).
//
// Run: node engine/test/bullet-carve-decals.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DECAL_FACE_MASK_ALL, DecalRingBuffer } from '../page/decals.ts'
import { rows } from '../page/edits.ts'
import { createPillarsLoop } from '../page/pillars-loop.ts'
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

// ── 3. pillars-loop.ts bullet, rocket, blast & laser decals ─────────────────
console.log('3. pillars-loop.ts bullet-impact, rocket-scorch, blast & surface-aligned laser decals')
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
    ragdolls: { onNearbyBlast: async () => false },
    limbs: {},
    folkSeen: new Map(),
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

  // Bullet hits: concrete (5.56) + steel (.50 cal) + wood stamped; glass/water/flesh skipped.
  loop.onBulletHit([100, 20, 50], [0, 0, -1], 7, 1)
  loop.onBulletHit([105, 20, 50], [0, 0, -1], 12, 2)
  loop.onBulletHit([108, 20, 50], [0, 0, -1], 10, 1)
  loop.onBulletHit([110, 20, 50], [0, 0, -1], 11, 1)
  loop.onBulletHit([115, 20, 50], [0, 0, -1], 5, 1)
  loop.onBulletHit([120, 20, 50], [0, 0, -1], 'flesh', 1)
  check(added.length === 3 && ring.count === 3, `onBulletHit stamped 3 material-aware decals (concreteSpall + metalSlag + woodSplinter) and skipped glass/water/flesh (got ${added.length})`)
  check(
    added[0].kind === 'concreteSpall' && added[1].kind === 'metalSlag' && added[2].kind === 'woodSplinter' && added[1].halfWidth > added[0].halfWidth,
    `material-aware impact kinds stamped cleanly (.50 cal metalSlag ${added[1].halfWidth} > 5.56 concreteSpall ${added[0].halfWidth})`,
  )
  check((added[1].emissive ?? 0) > (added[0].emissive ?? 0), `STEEL metalSlag decal has hotter molten emissive (${added[1].emissive}) than CONCRETE spall (${added[0].emissive})`)

  // Rocket hit on a vertical wall stamps wall-aligned scorch decal with DECAL_FACE_MASK_ALL.
  loop.onRocketHit([140, 25, 50], [0, 0, -1], 12)
  const rocketDecal = added[added.length - 1]
  check(
    rocketDecal.kind === 'scorch'
      && rocketDecal.normal[2] === -1
      && rocketDecal.faceMask === DECAL_FACE_MASK_ALL
      && rocketDecal.halfWidth >= 15
      && (rocketDecal.emissive ?? 0) >= 1.5,
    `onRocketHit stamps wall-aligned scorch decal (n=${JSON.stringify(rocketDecal.normal)}, w=${rocketDecal.halfWidth}, emit=${rocketDecal.emissive})`,
  )

  // Laser hit from muzzle 100 cells off-surface stamps RIGHT ON the wall surface (z = 50), never mid-air (z = 100).
  loop.onLaserHit([200, 20, 150], [200, 20, 50], [0, 0, 1])
  const laserFirst = added[added.length - 1]
  check(
    laserFirst.kind === 'laserBurn' && Math.abs(laserFirst.position[2] - 50) < 0.01,
    `muzzle-to-wall onLaserHit lands on the wall surface (z=${laserFirst.position[2]}, expected 50)`,
  )

  // Sweeping laser along the same wall after cooldown connects previous hit to new hit into a burn trench.
  await new Promise((r) => setTimeout(r, 125))
  loop.onLaserHit([200, 20, 150], [206, 20, 50], [0, 0, 1])
  const laserSweep = added[added.length - 1]
  check(
    laserSweep.kind === 'laserBurn'
      && Math.abs(laserSweep.position[0] - 203) < 0.01
      && Math.abs(laserSweep.position[2] - 50) < 0.01
      && laserSweep.halfWidth >= 4.0,
    `sweeping onLaserHit connects surface trench centered at x=${laserSweep.position[0]}, z=${laserSweep.position[2]}, halfW=${laserSweep.halfWidth}`,
  )

  // Blast scorch decal includes DECAL_FACE_MASK_ALL so vertical walls near blasts receive soot.
  loop.onBlast([300, 10, 50], 14)
  const blastDecal = added[added.length - 1]
  check(
    blastDecal.kind === 'scorch' && blastDecal.faceMask === DECAL_FACE_MASK_ALL && fogWakes.length === 1,
    `onBlast stamps DECAL_FACE_MASK_ALL scorch + explosion fog wake`,
  )

  // Reset hook clears decals cleanly.
  assert.equal(typeof resetHook, 'function')
  resetHook()
  check(ring.count === 0, 'reset hook clears all stamped combat decals')
  loop.dispose()
  } finally {
    globalThis.document = prevDoc
  }
}

if (failures.length > 0) {
  console.error(`\nbullet-carve-decals: ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('bullet-carve-decals: all checks passed')
