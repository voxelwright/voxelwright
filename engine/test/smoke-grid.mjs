// Room-colliding 32^3 volumetric smoke advection tests (#166), Node-runnable with zero GPU contention:
// 1. Ceiling pooling: fire in a sealed room rises to the ceiling, never leaks above it, and spreads laterally beneath it.
// 2. Window venting: opening a hole in one side wall lets pooled smoke vent out into exterior cells.
// 3. Recentering & performance: shifting the grid preserves overlapping smoke, and 20 full 32^3 steps average < 2.0 ms/step.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { performance } from 'node:perf_hooks'
import { SmokeGrid, SMOKE_CELL_SIZE, SMOKE_GRID_SIZE } from '../page/smoke-grid.ts'
import { puffs } from '../page/puffs.ts'
import { ball } from '../page/edits.ts'

const CELL = SMOKE_CELL_SIZE
const N = SMOKE_GRID_SIZE

// Helper: sealed room in grid coordinates centered around world origin:
// Room interior: ix in [10..21], iy in [8..15], iz in [10..21]
// Solid shell: floor iy=7, ceiling iy=16, walls ix=9, ix=22, iz=9, iz=22.
function makeRoomSampler(windowOpen = false) {
  return (wx, wy, wz) => {
    // Grid centered at (128, 128, 128) -> origin at (0, 0, 0).
    const ix = Math.floor(wx / CELL)
    const iy = Math.floor(wy / CELL)
    const iz = Math.floor(wz / CELL)
    const inBox = ix >= 9 && ix <= 22 && iy >= 7 && iy <= 16 && iz >= 9 && iz <= 22
    if (!inBox) return false
    const onFloor = iy === 7
    const onCeil = iy === 16
    const onWest = ix === 9
    const onEast = ix === 22
    const onNorth = iz === 9
    const onSouth = iz === 22
    // Window opening on the +x (east) wall near the upper half of the room.
    if (windowOpen && onEast && iy >= 12 && iy <= 15 && iz >= 14 && iz <= 17) return false
    return onFloor || onCeil || onWest || onEast || onNorth || onSouth
  }
}

const cellCenter = (i) => (i + 0.5) * CELL

// --- Test 1: Ceiling pooling in a sealed room ---
{
  const grid = new SmokeGrid()
  const sealed = makeRoomSampler(false)
  grid.recenter(128, 128, 128, sealed)
  assert.equal(grid.originX, 0)
  assert.equal(grid.originY, 0)
  assert.equal(grid.originZ, 0)

  // Fire near the floor at room center (ix=15, iy=9, iz=15).
  const fireX = cellCenter(15), fireY = cellCenter(9), fireZ = cellCenter(15)
  const dt = 1 / 20
  for (let s = 0; s < 80; s++) {
    grid.inject(fireX, fireY, fireZ, 1.4, 2.5)
    grid.step(dt, 0, 0)
  }

  // Verify ZERO smoke leaked above the solid ceiling (iy >= 16) or outside the sealed walls.
  let aboveCeiling = 0
  let outsideWalls = 0
  for (let y = 0; y < N; y++) {
    for (let z = 0; z < N; z++) {
      for (let x = 0; x < N; x++) {
        const d = grid.density[x + (z << 5) + (y << 10)]
        if (y >= 16) aboveCeiling += d
        if (x < 10 || x > 21 || z < 10 || z > 21 || y < 8 || y > 15) outsideWalls += d
      }
    }
  }
  assert.equal(aboveCeiling, 0, `smoke must not leak above solid ceiling (got ${aboveCeiling})`)
  assert.equal(outsideWalls, 0, `smoke must stay inside sealed room (got ${outsideWalls})`)

  // Verify smoke rose to the ceiling layer (iy=15) directly above the fire AND spread laterally across the ceiling!
  const centerCeil = grid.sampleAt(cellCenter(15), cellCenter(15), cellCenter(15))
  const lateralPlusX = grid.sampleAt(cellCenter(18), cellCenter(15), cellCenter(15))
  const lateralMinusX = grid.sampleAt(cellCenter(12), cellCenter(15), cellCenter(15))
  const lateralPlusZ = grid.sampleAt(cellCenter(15), cellCenter(15), cellCenter(18))
  const lateralMinusZ = grid.sampleAt(cellCenter(15), cellCenter(15), cellCenter(12))

  assert.ok(centerCeil > 0.15, `smoke must reach ceiling above fire (got ${centerCeil.toFixed(4)})`)
  assert.ok(lateralPlusX > 0.02, `smoke must spread laterally +x beneath ceiling (got ${lateralPlusX.toFixed(4)})`)
  assert.ok(lateralMinusX > 0.02, `smoke must spread laterally -x beneath ceiling (got ${lateralMinusX.toFixed(4)})`)
  assert.ok(lateralPlusZ > 0.02, `smoke must spread laterally +z beneath ceiling (got ${lateralPlusZ.toFixed(4)})`)
  assert.ok(lateralMinusZ > 0.02, `smoke must spread laterally -z beneath ceiling (got ${lateralMinusZ.toFixed(4)})`)

  // Verify samplePuffs returns valid visible puffs inside the room.
  const puffs = grid.samplePuffs(64)
  assert.ok(puffs.length > 10 && puffs.length <= 64, `samplePuffs returns visible cells (${puffs.length})`)
  for (const pf of puffs) {
    assert.ok(pf.y < 16 * CELL, `sampled puff stays below ceiling (y=${pf.y})`)
  }
  console.log(`ok  ceiling pooling: aboveCeiling=0, center=${centerCeil.toFixed(3)}, lateral=[+${lateralPlusX.toFixed(3)}, -${lateralMinusX.toFixed(3)}, +${lateralPlusZ.toFixed(3)}, -${lateralMinusZ.toFixed(3)}], puffs=${puffs.length}`)

  // --- Test 2: Window venting ---
  // Break open the east (+x) window at ix=22, iy=12..15, iz=14..17 and continue stepping!
  const vented = makeRoomSampler(true)
  grid.refreshSolids(vented)
  for (let s = 0; s < 60; s++) {
    grid.inject(fireX, fireY, fireZ, 1.4, 2.5)
    grid.step(dt, 4, 0)
  }

  let exteriorEast = 0
  let exteriorAboveRoof = 0
  for (let y = 0; y < N; y++) {
    for (let z = 0; z < N; z++) {
      for (let x = 23; x < N; x++) {
        exteriorEast += grid.density[x + (z << 5) + (y << 10)]
      }
      // Roof directly above the sealed room interior (x in 10..21) must still block smoke directly through the ceiling.
      if (y === 16) {
        for (let x = 10; x <= 21; x++) {
          exteriorAboveRoof += grid.density[x + (z << 5) + (y << 10)]
        }
      }
    }
  }
  assert.ok(exteriorEast > 0.15, `smoke must vent out through open window into exterior cells (got ${exteriorEast.toFixed(4)})`)
  assert.equal(exteriorAboveRoof, 0, `solid ceiling cells must still hold zero smoke (got ${exteriorAboveRoof})`)
  console.log(`ok  window venting: exteriorEast=${exteriorEast.toFixed(3)}, solidCeiling=0`)

  // --- Recenter preservation check ---
  const beforeShift = grid.sampleAt(cellCenter(15), cellCenter(15), cellCenter(15))
  grid.recenter(128 + 2 * CELL, 128, 128, vented)
  assert.equal(grid.originX, 2 * CELL, 'recenter snaps origin to 8-cell boundary')
  const afterShift = grid.sampleAt(cellCenter(15), cellCenter(15), cellCenter(15))
  assert.ok(Math.abs(afterShift - beforeShift) < 1e-6, `recenter preserves overlapping smoke (${beforeShift} -> ${afterShift})`)
  console.log(`ok  recenter preservation: originX=${grid.originX}, density preserved (${afterShift.toFixed(3)})`)
}

// --- Test 3: Performance benchmark (20 full 32^3 room-fire steps < 2.0 ms/step) ---
{
  const grid = new SmokeGrid()
  const room = makeRoomSampler(true)
  grid.recenter(128, 128, 128, room)
  const fireX = cellCenter(15), fireY = cellCenter(9), fireZ = cellCenter(15)
  // Fill the room and establish full ceiling pooling + venting before timing.
  for (let s = 0; s < 40; s++) {
    grid.inject(fireX, fireY, fireZ, 1.5, 2.5)
    grid.step(1 / 30, 4, 0)
  }
  const STEPS = 20
  const t0 = performance.now()
  for (let s = 0; s < STEPS; s++) {
    grid.inject(fireX, fireY, fireZ, 1.5, 2.5)
    grid.step(1 / 30, 4, 0)
  }
  const avgMs = (performance.now() - t0) / STEPS
  assert.ok(avgMs < 2.0, `32^3 SmokeGrid step must average < 2.0 ms/step (got ${avgMs.toFixed(3)} ms/step)`)
  console.log(`ok  performance: ${STEPS} populated-room steps averaged ${avgMs.toFixed(3)} ms/step (active=${grid.activeCount}, < 2.0 ms budget)`)
}

// --- Test 4: Batched SolidBoxSampler parity (full recenter, partial shift, bounded & out-of-bounds refresh) ---
{
  const room = makeRoomSampler(true)
  let boxCalls = 0
  let boxCells = 0
  const boxSampler = (ox, oy, oz, step, nx, ny, nz, out) => {
    boxCalls++
    boxCells += nx * ny * nz
    const plane = nx * nz
    for (let iy = 0; iy < ny; iy++) {
      const wy = oy + iy * step
      for (let iz = 0; iz < nz; iz++) {
        const wz = oz + iz * step
        const row = iy * plane + iz * nx
        for (let ix = 0; ix < nx; ix++) {
          out[row + ix] = room(ox + ix * step, wy, wz) ? 1 : 0
        }
      }
    }
  }
  const gScalar = new SmokeGrid()
  const gBox = new SmokeGrid()
  gScalar.recenter(128, 128, 128, room)
  gBox.recenter(128, 128, 128, room, boxSampler)
  assert.equal(boxCalls, 1, 'initial full recenter should make exactly 1 bulk box call')
  assert.deepEqual(gBox.solid, gScalar.solid, 'initial full recenter solid parity')

  boxCalls = 0
  boxCells = 0
  gScalar.recenter(128 + 2 * CELL, 128 - 1 * CELL, 128 + 3 * CELL, room)
  gBox.recenter(128 + 2 * CELL, 128 - 1 * CELL, 128 + 3 * CELL, room, boxSampler)
  assert.ok(boxCalls <= 3, `partial shift should make <= 3 slab calls (got ${boxCalls})`)
  assert.ok(boxCells < 32 * 32 * 32, `partial shift should sample only new slabs (got ${boxCells})`)
  assert.deepEqual(gBox.solid, gScalar.solid, 'partial shift solid parity')

  // Out-of-bounds refreshSolids must be a no-op with 0 sampler calls.
  boxCalls = 0
  gBox.refreshSolids(room, { minX: 10000, minY: 10000, minZ: 10000, maxX: 10032, maxY: 10032, maxZ: 10032 }, boxSampler)
  assert.equal(boxCalls, 0, 'out-of-bounds refreshSolids must not invoke sampler')
  console.log('ok  SolidBoxSampler parity: full recenter, partial 3-slab shift, out-of-bounds skip')
}

// --- Test 5: Real core.wasm world_solid_box parity and zero Ground::kept (512 KB) allocations on phone tier ---
{
  const wasmUrl = new URL('../page/core.wasm', import.meta.url)
  if (fs.existsSync(wasmUrl)) {
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmUrl), {})
    const core = instance.exports
    core.bay_begin()
    core.world_budget(2, 8, 48, 1200)
    const tell = (words) => {
      const room = core.edits_room(words.length)
      new Int32Array(core.memory.buffer, room, words.length).set(words)
      core.world_edit(-1)
    }
    tell(ball(502509, 550, 718730, 32, 0).words)
    tell(ball(502707, 513, 718672, 32, 0).words)

    const solidOne = (x, y, z) => core.world_solid(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0
    const solidBox = (ox, oy, oz, step, nx, ny, nz, out) => {
      const ptr = core.world_solid_box(ox, oy, oz, step, nx, ny, nz)
      const n = nx * ny * nz
      if (ptr && n > 0) out.set(new Uint8Array(core.memory.buffer, ptr, n))
    }
    const gBox = new SmokeGrid()
    gBox.recenter(502509, 550, 718730, solidOne, solidBox)
    assert.equal(core.core_mem_stat(5), 0, 'world_solid_box must not allocate 512 KB Ground::kept sectors')

    const gScalar = new SmokeGrid()
    gScalar.recenter(502509, 550, 718730, solidOne)
    assert.deepEqual(gBox.solid, gScalar.solid, 'world_solid_box must match world_solid bit-for-bit')
    console.log('ok  core.wasm world_solid_box: bit-exact parity, kept_cells=0 on phone tier')
  }
}

// --- Test 6: Regression guard against puffs.ts feedGrid <-> draw recenter ping-pong ---
// Reproduces the exact iPhone session geometry (eye [502736, 546, 718763] vs burning blast [502509, 550, 718730],
// 22.9 m apart > HALF_SPAN 12.8 m) which previously called grid.recenter twice per frame (60,160 world_kind calls/frame).
{
  const savedGlobal = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
  }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, INDEX: 16, COPY_DST: 8 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4 }
  try {
    const noop = () => {}
    const mockPass = { setViewport: noop, setScissorRect: noop, setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw: noop, drawIndexed: noop, end: noop }
    const mockEncoder = { beginRenderPass: () => mockPass }
    const mockDevice = {
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipelineAsync: async () => ({}),
      createBuffer: () => ({ destroy: noop }),
      createTexture: () => ({ createView: () => ({}), destroy: noop }),
      createBindGroup: () => ({}),
      createSampler: () => ({}),
      queue: { writeBuffer: noop, writeTexture: noop },
    }
    const smoke = await puffs(mockDevice, 'rgba16float')
    let boxCalls = 0
    let scalarCalls = 0
    const isSolid = (_x, y, _z) => { scalarCalls++; return y < 518 }
    const boxSampler = (ox, oy, oz, step, nx, ny, nz, out) => {
      boxCalls++
      const plane = nx * nz
      for (let iy = 0; iy < ny; iy++) {
        const solidY = (oy + iy * step) < 518 ? 1 : 0
        out.fill(solidY, iy * plane, (iy + 1) * plane)
      }
    }
    smoke.setSolidSampler(isSolid, boxSampler)

    const fire = [502509, 550, 718730]
    const solidFlameA = [502509, 500, 718730] // underground solid coarse cell
    const solidFlameB = [502560, 500, 718730] // another solid coarse cell
    const view = {
      eye: [502736, 546, 718763],
      forward: [-0.97, -0.03, -0.24],
      right: [0.24, 0, -0.97],
      up: [0, 1, 0],
      tanHalf: 0.84,
    }
    const target = { color: {}, depth: {}, size: [440, 894], allocSize: [440, 894] }

    // Frame 0: distant fire (22.9 m away) initializes the grid once; draw() must NOT yank it back to view.eye.
    smoke.flame(fire, 0.1)
    smoke.step(0.1)
    smoke.draw(mockEncoder, target, view)
    assert.equal(boxCalls, 1, `frame 0 should recenter exactly once (got ${boxCalls})`)
    assert.equal(scalarCalls, 0, 'bulk boxSampler should handle all sampling with 0 scalar fallback calls')
    assert.ok(smoke.smokeGrid.activeCount > 0, 'smoke must remain active after draw() when fire is 23 m from eye')

    // Frames 1..30: steady-state burning 22.9 m away -> ZERO recenters!
    for (let f = 1; f <= 30; f++) {
      smoke.flame(fire, 0.1)
      smoke.step(0.1)
      smoke.draw(mockEncoder, target, view)
    }
    assert.equal(boxCalls, 1, `steady-state fire 23 m away must trigger 0 extra recenters (got ${boxCalls - 1})`)
    assert.ok(smoke.smokeGrid.activeCount > 0, 'smoke must keep accumulating over 30 frames')

    // Moving camera > 64 m away clears the grid cleanly with 0 recenters.
    const farView = { ...view, eye: [504000, 546, 718763] }
    smoke.draw(mockEncoder, target, farView)
    assert.equal(smoke.smokeGrid.activeCount, 0, 'grid should clear when camera moves > 64 m away')
    assert.equal(boxCalls, 1, 'clearing distant grid must not trigger a recenter')

    // Multiple out-of-grid flames hitting solid coarse cells in the same step must recenter at most once
    // (1 partial shift takes <= 3 disjoint slab calls; a second distant solid flame in the same step takes 0).
    const nearView = { ...view, eye: [502650, 546, 718730] }
    smoke.draw(mockEncoder, target, nearView)
    const callsBeforeSolidFlames = boxCalls
    smoke.flame(solidFlameA, 0.1)
    smoke.flame(solidFlameB, 0.1)
    smoke.flame([502620, 500, 718730], 0.1)
    const callsAfterFirstRecenter = boxCalls
    assert.ok(callsAfterFirstRecenter - callsBeforeSolidFlames <= 3, `single partial shift uses <= 3 slab calls (got ${callsAfterFirstRecenter - callsBeforeSolidFlames})`)
    // A second out-of-grid solid flame in the same step must trigger 0 further boxCalls (recenter cap = 1/step).
    smoke.flame([502900, 500, 718730], 0.1)
    assert.equal(boxCalls, callsAfterFirstRecenter, `second out-of-grid flame in same step must make 0 box calls (got ${boxCalls - callsAfterFirstRecenter})`)
    console.log('ok  puffs.ts SmokeGrid ping-pong guard: 0 steady-state recenters across 30 frames, active smoke preserved')
  } finally {
    globalThis.GPUShaderStage = savedGlobal.GPUShaderStage
    globalThis.GPUBufferUsage = savedGlobal.GPUBufferUsage
    globalThis.GPUTextureUsage = savedGlobal.GPUTextureUsage
  }
}
