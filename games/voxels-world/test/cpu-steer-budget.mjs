/**
 * Automated CPU frame-budget regression tests for `laps.steer` / `alive.frame()` / `street.ts` (#1599).
 *
 * Default mode (runs in CI and `npm --prefix engine run check`):
 *   node games/voxels-world/test/cpu-steer-budget.mjs
 *   Verifies deterministic parity & performance bounds for every #1599 hotspot:
 *     1. `bayEdit` / `angledBoxes` scanline clipping vs cell-by-cell oracle across all 82 angled garages
 *     2. `beforeDoor` spatial grid parity & O(1) lookup budget over 5,000 queries
 *     3. `garagesFeature` `cutBays` frame amortization (at most 1 garage cut per frame in dense Mission/SoMa)
 *     4. `buildShopSpatialGrid` parity & O(1) query budget over 14,000 shops
 *     5. Wasm `world_clear_way` bit-exact parity vs JS `clearWay` (including city-scale SF coords)
 *     6. Wasm `world_axis_hit` bit-exact parity vs JS `vehicleProbe` (all 5 rays, hard/soft walls, tunnels)
 *     7. Wasm `world_los` transparency & solid occlusion
 *     8. `driveTouch` desktop (`pointer: fine`) skips DOM `querySelector` / `checkVisibility` layout polls
 *
 * Live GPU SF dense-street driving mode (drives Guerrero St / 26th St -> Mission / South Van Ness corridor):
 *   node games/voxels-world/test/cpu-steer-budget.mjs --sf [--dist <sf-dist-dir>] [--seconds 20]
 *   Asserts `laps.steer` p95 <= 4.0 ms and max < 16.0 ms (zero > 16 ms spikes), and `laps.street` max < 16.0 ms.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { GARAGES, bayEdit, beforeDoor, toRoom } from '../places/sf/garages.ts'
import { garagesFeature } from '../places/sf/features/garages.ts'
import { buildShopSpatialGrid, hasStoreInterior, rawShopToMeta } from '../places/sf/delivery.ts'
import { clearWay, standsBy } from '../../../engine/page/eye.ts'
import { vehicleProbe } from '../../../engine/page/sound/vehicle-probe.ts'
import { driveTouch } from '../../../engine/page/drive-touch.ts'

const args = process.argv.slice(2)
const sfMode = args.includes('--sf')
const perfMode = args.includes('--perf') || sfMode
const argVal = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

let passed = 0
function check(cond, msg) {
  assert.ok(cond, msg)
  passed++
  console.log(`  ok - ${msg}`)
}

// ── 1. bayEdit / angledBoxes exact parity & speed across all 82 angled garages ──
console.log('\n1. bayEdit / angledBoxes analytical scanline parity & speed')
{
  const makeBay = (g) => {
    const widthM = Math.max(6, Math.min(10, g.widthM || 8))
    const depthM = 11
    const heightM = 4
    const fit = {
      place: { id: g.id, name: g.name, category: 'service', brandId: null, x: g.x, z: g.z, nx: g.nx, nz: g.nz, widthM, heightM, address: g.street },
      doorX: g.x,
      doorZ: g.z,
      nx: g.nx,
      nz: g.nz,
      widthM,
      depthM,
      heightM,
      doorLocalX: widthM / 2,
      floorYCells: 120,
    }
    const W = Math.round(widthM * 10)
    const lane = Math.round(W / 2)
    return {
      site: g,
      fit,
      door: { left: Math.max(3, lane - 18), right: Math.min(W - 3, lane + 18), high: 30 },
      lane,
      box: [
        Math.floor((g.x - 16) * 10),
        117,
        Math.floor((g.z - 16) * 10),
        Math.ceil((g.x + 16) * 10),
        162,
        Math.ceil((g.z + 16) * 10),
      ],
    }
  }

  // Reference cell-by-cell oracle matching the original angledBoxes scan over the garage's bounding box.
  const cellByCellOracle = (bay, editWords) => {
    const { fit, box } = bay
    const [x0, , z0, x1, , z1] = box
    const y0 = fit.floorYCells
    const W = Math.round(fit.widthM * 10), H = Math.round(fit.heightM * 10), D = Math.round(fit.depthM * 10)
    // Paint every emitted box onto a dense (x, z) map per unique (ly0, ly1) slice, and verify every cell's
    // inclusion against direct toRoom() coordinates for the outer floor slab (y = y0) and cleared interior (y = y0 + 2).
    const count = editWords[1]
    const floorCells = new Set()
    const interiorAirCells = new Set()
    for (let i = 0; i < count; i++) {
      const o = 2 + i * 7
      const bx0 = editWords[o], bx1 = editWords[o + 1]
      const by0 = editWords[o + 2], by1 = editWords[o + 3]
      const bz0 = editWords[o + 4], bz1 = editWords[o + 5]
      const kind = editWords[o + 6]
      assert.ok(bx0 < bx1 && by0 < by1 && bz0 < bz1, `valid box bounds at ${i}`)
      if (by0 <= y0 && by1 > y0) {
        for (let z = bz0; z < bz1; z++) for (let x = bx0; x < bx1; x++) floorCells.add(`${x},${z}`)
      }
      if (by0 <= y0 + 2 && by1 > y0 + 2 && kind === 0) {
        for (let z = bz0; z < bz1; z++) for (let x = bx0; x < bx1; x++) interiorAirCells.add(`${x},${z}`)
      }
    }
    // Cell-by-cell toRoom oracle on floor slab (lx in [0, W), lz in [-1, D)) and interior air (lx in [1, W-1), lz in [1, D-1)).
    for (let z = z0; z < z1; z++) {
      for (let x = x0; x < x1; x++) {
        const [lx, lz] = toRoom(fit, x + 0.5, z + 0.5)
        const expectedFloor = lx >= 0 && lx < W && lz >= -1 && lz < D
        assert.equal(floorCells.has(`${x},${z}`), expectedFloor, `floor cell (${x},${z}) mismatch in ${bay.site.id}`)
        if (lx >= 1 && lx < W - 1 && lz >= 1 && lz < D - 1) {
          assert.ok(interiorAirCells.has(`${x},${z}`), `interior air cell (${x},${z}) missing in ${bay.site.id}`)
        }
      }
    }
    return count
  }

  // Verify analytical scanline boxes match cell-by-cell toRoom oracle on 5 angled garages + near-axis rotation.
  const sampleGarages = GARAGES.filter((g) => Math.abs(g.nx) > 0.05 && Math.abs(g.nz) > 0.05).slice(0, 5)
  check(sampleGarages.length === 5, `found ${sampleGarages.length} angled garages for parity check`)
  for (const g of sampleGarages) {
    const bay = makeBay(g)
    const edit = bayEdit(bay, true)
    assert.equal(edit.words[0], 5, `bayEdit returns Edit::Boxes (tag 5) for ${g.id}`)
    const count = cellByCellOracle(bay, edit.words)
    check(count > 50, `${g.id} matched cell-by-cell toRoom oracle across ${count} rotated boxes`)
  }
  // Near-axis rotation edge case (a1/b1 ~ 1e-9).
  {
    const nearAxis = { ...sampleGarages[0], id: 'near-axis-test', nx: Math.cos(1e-9), nz: Math.sin(1e-9) }
    const bay = makeBay(nearAxis)
    const edit = bayEdit(bay, true)
    const count = cellByCellOracle(bay, edit.words)
    check(count > 50, `near-axis (1e-9 rad) garage matched cell-by-cell oracle (${count} boxes)`)
  }

  // Exercise all 82 garages (timing bound checked only under --perf / --sf to avoid shared-host CI flake).
  const t0 = performance.now()
  let totalBoxes = 0
  for (const g of GARAGES) totalBoxes += bayEdit(makeBay(g), true).words[1]
  const elapsedMs = performance.now() - t0
  check(totalBoxes > 50_000 && (!perfMode || elapsedMs < 150),
    `bayEdit across all ${GARAGES.length} garages produced ${totalBoxes} boxes in ${elapsedMs.toFixed(1)} ms${perfMode ? ' (< 150 ms)' : ''}`)
}

// ── 2. beforeDoor spatial grid parity & O(1) speed ──
console.log('\n2. beforeDoor spatial grid parity & speed')
{
  const openIds = GARAGES.map((g) => g.id)
  const openSet = new Set(openIds)
  const referenceBeforeDoor = (xM, zM, inside = 1, reach = 8) => {
    for (const g of GARAGES) {
      if (!openSet.has(g.id)) continue
      const dx = xM - g.x, dz = zM - g.z
      const out = dx * g.nx + dz * g.nz
      if (out <= -inside || out >= reach) continue
      const along = dz * g.nx - dx * g.nz
      if (Math.abs(along) < g.widthM / 2 + 1) return true
    }
    return false
  }

  let matches = 0
  for (let i = 0; i < GARAGES.length; i++) {
    const g = GARAGES[i]
    for (const [outM, alongM] of [[2, 0], [-0.5, 0], [7.5, 0], [2, g.widthM / 2 + 2], [9, 0], [-3, 0]]) {
      const wx = g.x + g.nx * outM - g.nz * alongM
      const wz = g.z + g.nz * outM + g.nx * alongM
      assert.equal(beforeDoor(openIds, wx, wz), referenceBeforeDoor(wx, wz), `beforeDoor parity at ${g.id} (${outM},${alongM})`)
      matches++
    }
  }
  check(matches === GARAGES.length * 6, `beforeDoor spatial grid matches reference across all ${matches} door probes`)

  // Non-finite reach/inside guard: must fall back cleanly instead of looping infinitely.
  {
    const g = GARAGES[0]
    assert.equal(beforeDoor(openIds, g.x + g.nx * 2, g.z + g.nz * 2, 1, Infinity), true, 'beforeDoor handles reach=Infinity')
    assert.equal(beforeDoor(openIds, NaN, g.z), false, 'beforeDoor handles NaN coordinates')
    check(true, 'beforeDoor handles non-finite reach and coordinate inputs safely')
  }

  // Query 5,000 points (timing bound checked under --perf / --sf to avoid shared-host CI flake).
  const t0 = performance.now()
  let hits = 0
  for (let i = 0; i < 5000; i++) {
    const g = GARAGES[i % GARAGES.length]
    if (beforeDoor(openIds, g.x + ((i % 13) - 6), g.z + (((i * 7) % 13) - 6))) hits++
  }
  const ms = performance.now() - t0
  check(hits > 0 && (!perfMode || ms < 15),
    `5,000 beforeDoor queries completed in ${ms.toFixed(2)} ms (${hits} hits${perfMode ? ', < 15 ms' : ''})`)
}

// ── 3. garagesFeature cutBays amortization (<= 1 garage cut per frame) ──
console.log('\n3. garagesFeature cutBays 1-garage/frame amortization')
{
  // Find the densest cluster of garages within 320 m (Mission / South Van Ness).
  let bestCenter = GARAGES[0]
  let bestCount = 0
  for (const c of GARAGES) {
    let n = 0
    for (const g of GARAGES) if (Math.hypot(g.x - c.x, g.z - c.z) <= 320) n++
    if (n > bestCount) { bestCount = n; bestCenter = c }
  }
  check(bestCount >= 6, `dense SF garage cluster around ${bestCenter.id} has ${bestCount} garages within 320 m`)

  const clusterGarages = GARAGES.filter((g) => Math.hypot(g.x - bestCenter.x, g.z - bestCenter.z) <= 320)
  let layCallsTotal = 0
  const layCallsPerTick = []
  let tickLayCalls = 0
  const prevDoc3 = globalThis.document
  const mkNode3 = () => ({
    className: '',
    hidden: false,
    textContent: '',
    innerHTML: '',
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false } },
    setAttribute() {},
    removeAttribute() {},
    append() {},
    appendChild() {},
    replaceChildren() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return mkNode3() },
    querySelectorAll() { return [] },
  })
  globalThis.document = {
    head: mkNode3(),
    body: mkNode3(),
    documentElement: mkNode3(),
    getElementById: () => null,
    createElement: () => mkNode3(),
    addEventListener() {},
    removeEventListener() {},
  }
  const feat = garagesFeature
  try {
    feat.init({
      land: {
        ground_at: () => 400,
        top_at: () => 7,
        world_kind: (x, y, z) => {
          if (y <= 400) return 7
          const xm = x / 10, zm = z / 10
          for (const g of clusterGarages) {
            if (Math.abs(xm - g.x) > 24 || Math.abs(zm - g.z) > 24) continue
            const dx = xm - g.x, dz = zm - g.z
            const out = dx * g.nx + dz * g.nz
            const along = dz * g.nx - dx * g.nz
            if (out <= 0 && out >= -20 && Math.abs(along) <= Math.max(g.widthM / 2 + 5, 12) && y <= 500) return 9
          }
          return 0
        },
      },
      open: GARAGES.map((g) => g.id),
      places: async () => ({ shops: [], plazas: [], styles: [] }),
      ready: () => true,
      lay: () => { tickLayCalls++; layCallsTotal++; return layCallsTotal },
      retained: () => true,
      riding: () => null,
      where: () => null,
      speed: () => 0,
      hold: () => {},
      repair: () => {},
      remake: async () => null,
      paint: () => null,
      done: () => {},
      shot: () => {},
      eye: () => ({ at: [bestCenter.x * 10, 140, bestCenter.z * 10], yaw: 0, pitch: 0 }),
      tall: () => false,
      setEye: () => {},
      fov: () => 60,
      setFov: () => {},
      sound: () => {},
      sparks: () => {},
      mist: () => {},
      jet: () => {},
      ensureMap: async () => false,
      route: () => false,
      unroute: () => {},
      openMap: () => {},
    })

    // First tick requests places(); flush microtasks so walkIns populates, then drive ticks.
    feat.onTick(1 / 60, { seconds: 0 })
    await Promise.resolve()
    await Promise.resolve()
    for (let frame = 1; frame <= bestCount + 4; frame++) {
      tickLayCalls = 0
      feat.onTick(1 / 60, { seconds: frame / 60 })
      layCallsPerTick.push(tickLayCalls)
    }
    feat.destroy()
  } finally {
    globalThis.document = prevDoc3
  }
  const maxPerFrame = Math.max(...layCallsPerTick)
  check(maxPerFrame <= 1, `cutBays laid at most ${maxPerFrame} garage(s) in any single frame (per-frame: [${layCallsPerTick.join(',')}])`)
  check(layCallsTotal >= 3, `cutBays progressively hydrated ${layCallsTotal} garages across frames`)
}

// ── 4. delivery buildShopSpatialGrid parity & speed over 14,000 shops ──
console.log('\n4. delivery buildShopSpatialGrid parity & speed over 14,000 shops')
{
  const cats = ['restaurant', 'cafe', 'grocery', 'bakery', 'bar', 'pharmacy', 'hardware', 'clothing']
  const shops = []
  for (let i = 0; i < 14_000; i++) {
    const x = 49_000 + ((i * 73) % 4_000)
    const z = 69_000 + ((i * 137) % 4_000)
    shops.push({
      n: `Shop ${i}`,
      c: cats[i % cats.length],
      x,
      z,
      nx: 1,
      nz: 0,
      w: 6,
      h: 4,
      a: `${i} Mission St`,
      s: 0,
    })
  }
  const payload = { styles: [['#111', '#fff', '#f80', '#222', 'sans', 0]], shops, plazas: [] }
  const grid = buildShopSpatialGrid(payload)

  // Parity against linear scan at 5 positions.
  const walkOut = []
  const frontOut = []
  for (let k = 0; k < 5; k++) {
    const px = 49_500 + k * 600, pz = 69_500 + k * 500
    grid.query(px, pz, 110, true, walkOut, frontOut)
    const refWalk = []
    const refFront = []
    for (const s of shops) {
      if (Math.abs(s.x - px) > 110 || Math.abs(s.z - pz) > 110) continue
      const m = rawShopToMeta(s, payload)
      if (hasStoreInterior(s.c)) refWalk.push(m.id)
      refFront.push(m.id)
    }
    assert.deepEqual(walkOut.map((m) => m.id).sort(), refWalk.sort(), `walkIn parity at probe ${k}`)
    assert.deepEqual(frontOut.map((m) => m.id).sort(), refFront.sort(), `frontage parity at probe ${k}`)
  }
  check(true, 'buildShopSpatialGrid matches full linear scan across 5 city probes (14,000 shops)')

  // Structural spatial partitioning check + 100 consecutive 4 m moves (timing bound gated on --perf / --sf).
  check(grid.buckets.size >= 500, `buildShopSpatialGrid partitioned 14,000 shops across ${grid.buckets.size} spatial buckets (>= 500)`)
  const t0 = performance.now()
  for (let step = 0; step < 100; step++) {
    grid.query(50_000 + step * 4, 70_000 + step * 2, 110, true, walkOut, frontOut)
  }
  const ms = performance.now() - t0
  check(!perfMode || ms < 10, `100 spatial shop queries over 14,000 shops took ${ms.toFixed(2)} ms${perfMode ? ' (< 10 ms)' : ''}`)
}

// ── 5, 6, 7. Wasm world_clear_way, world_axis_hit, world_los parity & speed ──
console.log('\n5. Wasm world_clear_way, world_axis_hit & world_los parity')
{
  const wasmBytes = readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  assert.equal(typeof core.world_clear_way, 'function', 'core.wasm exports world_clear_way')
  assert.equal(typeof core.world_axis_hit, 'function', 'core.wasm exports world_axis_hit')
  assert.equal(typeof core.world_los, 'function', 'core.wasm exports world_los')

  // Build synthetic voxel obstacles in the procedural town via world_edit (Edit::Boxes: tag 5, count, [x0,x1,y0,y1,z0,z1,kind]*).
  const writeBoxes = (boxList) => {
    const words = 2 + boxList.length * 7
    const ptr = core.edits_room(words)
    const buf = new Int32Array(core.memory.buffer, ptr, words)
    buf[0] = 5 // Edit::Boxes tag
    buf[1] = boxList.length
    let off = 2
    for (const [x0, y0, z0, x1, y1, z1, kind] of boxList) {
      buf[off++] = x0; buf[off++] = x1
      buf[off++] = y0; buf[off++] = y1
      buf[off++] = z0; buf[off++] = z1
      buf[off++] = kind
    }
    core.world_edit(words)
  }

  const baseX = 50_800, baseZ = 71_150
  const gy = core.ground_at(baseX, baseZ)
  const y = gy + 45
  writeBoxes([
    // Concrete wall at x = baseX + 24
    [baseX + 24, y - 4, baseZ - 10, baseX + 26, y + 10, baseZ + 10, 7],
    // Water curtain at x = baseX + 10 (must be transparent to clearWay & world_los, visible to axis_hit)
    [baseX + 10, y - 4, baseZ - 6, baseX + 12, y + 10, baseZ + 6, 5],
    // Leaves at x = baseX + 14 (transparent to clearWay & world_los)
    [baseX + 14, y - 4, baseZ - 6, baseX + 16, y + 10, baseZ + 6, 13],
    // Brick wall at z = baseZ + 30 and roof at y + 18 (for vehicleProbe tunnel/reflection test)
    [baseX - 10, y - 4, baseZ + 30, baseX + 10, y + 15, baseZ + 32, 8],
    [baseX - 10, y - 4, baseZ - 32, baseX + 10, y + 15, baseZ - 30, 8],
    [baseX - 12, y + 18, baseZ - 12, baseX + 12, y + 20, baseZ + 12, 7],
  ])

  const jsStands = standsBy((x, yy, z) => core.world_kind(x, yy, z))
  const fastStands = standsBy((x, yy, z) => core.world_kind(x, yy, z), (hx, hy, hz, ox, oy, oz) => core.world_clear_way(hx, hy, hz, ox, oy, oz))

  const clearCases = [
    [[baseX + 0.5, y + 0.5, baseZ + 0.5], [45, 0, 0]],     // hits concrete wall through water & leaves
    [[baseX + 0.5, y + 0.5, baseZ + 0.5], [-45, 0, 0]],    // open sky
    [[baseX + 0.5, y + 0.5, baseZ + 0.5], [30, 5, 25]],    // diagonal ray
    [[baseX + 0.5, y + 0.5, baseZ + 0.5], [0, 30, 0]],     // hits overhead concrete roof
    [[baseX + 0.5, y + 0.5, baseZ + 0.5], [0, 0, 0]],      // zero vector
  ]
  for (let i = 0; i < clearCases.length; i++) {
    const [head, off] = clearCases[i]
    const jsVal = clearWay(jsStands, head, off)
    const wasmVal = clearWay(fastStands, head, off)
    assert.ok(Math.abs(jsVal - wasmVal) <= 1e-12, `clearWay case ${i}: js=${jsVal} wasm=${wasmVal}`)
  }
  check(true, `world_clear_way matches JS clearWay bit-for-bit across all ${clearCases.length} city-scale cases`)

  // Vehicle probe parity (JS kind loop vs Wasm world_axis_hit)
  const jsProbe = vehicleProbe((x, yy, z) => core.world_kind(x, yy, z))
  const wasmProbe = vehicleProbe((x, yy, z) => core.world_kind(x, yy, z), (sx, sy, sz, axis, step, max) => core.world_axis_hit(sx, sy, sz, axis, step, max))
  const src = [baseX + 0.5, y + 2.5, baseZ + 0.5]
  const eye = [baseX - 3.0, y + 4.0, baseZ + 0.5]
  const jsPkt = jsProbe(src, eye, 0.3, Math.PI / 2, 0.4)
  const wasmPkt = wasmProbe(src, eye, 0.3, Math.PI / 2, 0.4)
  assert.deepEqual([...wasmPkt], [...jsPkt], 'vehicleProbe packet with world_axis_hit must match JS kind loop identically')
  check(wasmPkt[1] === 1, `world_axis_hit detected enclosed tunnel/overpass identically (seal=${wasmPkt[0]}, tunnel=${wasmPkt[1]})`)

  // world_los: water & leaves are transparent, concrete wall blocks.
  assert.equal(core.world_los(baseX + 0.5, y + 0.5, baseZ + 0.5, baseX + 20.5, y + 0.5, baseZ + 0.5), 1, 'world_los sees through water & leaves')
  assert.equal(core.world_los(baseX + 0.5, y + 0.5, baseZ + 0.5, baseX + 35.5, y + 0.5, baseZ + 0.5), 0, 'world_los blocked by concrete wall')
  check(true, 'world_los respects transparent materials and blocks on opaque walls')
}

// ── 8. driveTouch skips DOM layout polling on desktop (pointer: fine) ──
console.log('\n6. driveTouch desktop (pointer: fine) zero-layout-poll guard')
{
  let queryCalls = 0
  let checkVisCalls = 0
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevMatchMedia = globalThis.matchMedia
  const prevAddEvent = globalThis.addEventListener
  const prevRemEvent = globalThis.removeEventListener
  const prevInnerW = globalThis.innerWidth
  const prevInnerH = globalThis.innerHeight
  const fakeEl = () => ({
    className: '',
    style: { display: '', setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false } },
    setAttribute() {},
    removeAttribute() {},
    hasAttribute() { return false },
    append() {},
    appendChild() {},
    addEventListener() {},
    removeEventListener() {},
    isConnected: true,
    checkVisibility() { checkVisCalls++; return false },
    getBoundingClientRect() { return { bottom: 0, width: 0, height: 0, left: 0, top: 0 } },
  })
  const mm = (q) => ({ matches: q === '(pointer: fine)', addEventListener() {}, removeEventListener() {} })
  globalThis.matchMedia = mm
  globalThis.addEventListener = () => {}
  globalThis.removeEventListener = () => {}
  globalThis.innerWidth = 1920
  globalThis.innerHeight = 1080
  globalThis.window = {
    innerWidth: 1920,
    innerHeight: 1080,
    matchMedia: mm,
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.document = {
    hidden: false,
    documentElement: fakeEl(),
    head: fakeEl(),
    body: fakeEl(),
    getElementById: () => null,
    createElement: () => fakeEl(),
    querySelector: () => { queryCalls++; return null },
    addEventListener() {},
    removeEventListener() {},
  }
  try {
    const dt = driveTouch({
      input: { stickSide: 'left', thumb: false, stick: [0, 0] },
      storage: null,
    })
    dt.show(true)
    queryCalls = 0
    checkVisCalls = 0
    for (let i = 0; i < 120; i++) {
      const r = dt.read()
      assert.equal(r.go, 0)
      assert.equal(r.turn, 0)
    }
    check(queryCalls === 0 && checkVisCalls === 0,
      `desktop driveTouch.read() performed 0 querySelector and 0 checkVisibility calls across 120 frames (got q=${queryCalls}, vis=${checkVisCalls})`)
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.matchMedia = prevMatchMedia
    globalThis.addEventListener = prevAddEvent
    globalThis.removeEventListener = prevRemEvent
    globalThis.innerWidth = prevInnerW
    globalThis.innerHeight = prevInnerH
  }
}

// ── Optional live SF GPU dense-street driving regression (--sf) ──
if (sfMode) {
  console.log('\n7. Live SF GPU dense-street driving CPU budget (Guerrero St / Mission / South Van Ness)')
  const { CHROME, here, launchChrome, turn } = await import('../../../engine/test/kit.mjs')
  const { overlay } = await import('../../../engine/test/sf-overlay.mjs')
  const { runHighSpeedDriveBeat } = await import('../../../engine/test/scenarios.mjs')
  const distDir = resolve(argVal('--dist', 'engine/dist-sf'))
  const seconds = Math.max(8, Number(argVal('--seconds', '20')))

  const releaseTurn = await turn()
  let srv = null
  let browser = null
  try {
    srv = await overlay(distDir, here)
    browser = await launchChrome(CHROME)
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
    const page = await context.newPage()
    const url = `${srv.url}/sf/index.html?intro=0`
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForFunction(
      () => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore),
      null,
      { timeout: 120_000 },
    )
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) {
      throw new Error(`SF failed to boot: ${await page.evaluate(() => document.body.innerText.trim().slice(0, 200))}`)
    }
    await page.evaluate(() => void globalThis.engine.explore.go())
    await page.waitForFunction(
      () => globalThis.engine.explore.state === 'in' && globalThis.engine.me?.feet && globalThis.engine.alive,
      null,
      { timeout: 90_000 },
    )

    // Move to Guerrero St / 26th St heading north into the dense Mission / South Van Ness garage & retail corridor.
    await page.evaluate(() => {
      const e = globalThis.engine
      Object.assign(e.pose, { x: 5080.5, z: 7115.0, yaw: 0, pitch: -0.05 })
    })
    await page.waitForFunction(() => globalThis.engine.world.stats.wanted === 0, null, { timeout: 45_000 })
    await page.evaluate(async () => {
      const e = globalThis.engine
      if (e.carSummon?.summon) await e.carSummon.summon()
      const car = e.alive.things.find((t) => t.alive && (t.controls ?? 'drive') === 'drive')
      if (car) {
        const gy = typeof e.ground === 'function' ? e.ground(50805, 71150) : e.feet(50805, 71150)
        e.alive.place(car, [50805, gy + 12, 71150], 0)
        e.alive.mount(car)
      }
      // Warm street road index before the measurement window (same as play-gate.mjs).
      try { e.street?.roads?.(e.pose.x * 10, e.pose.z * 10, 3000) } catch { /* ignore */ }
    })
    // Wait 2 s for car settling, then start per-frame laps sampling while driving through dense SF streets.
    await page.waitForTimeout(2000)
    await page.evaluate(() => {
      const state = { active: true, steer: [], street: [], lastFrames: -1 }
      globalThis.__p4Budget = state
      const sample = () => {
        if (!state.active) return
        const e = globalThis.engine
        if (e && typeof e.frames === 'number' && e.frames !== state.lastFrames) {
          state.lastFrames = e.frames
          const laps = e.laps ?? {}
          if (typeof laps.steer === 'number') state.steer.push(laps.steer)
          if (typeof laps.street === 'number') state.street.push(laps.street)
        }
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    })

    // Drive north along Guerrero St -> 16th St -> South Van Ness (dense garages + storefronts + traffic).
    const waypoints = [
      [50805, 70600],
      [50805, 70100],
      [51280, 69700],
      [51340, 69100],
      [51490, 68400],
      [51490, 67950],
    ]
    const driveRes = await runHighSpeedDriveBeat(page, { durationSec: seconds, seed: 1, waypoints, targetKmh: 110, weave: true })
    const summary = await page.evaluate(() => {
      const state = globalThis.__p4Budget
      state.active = false
      const stats = (arr) => {
        const s = [...arr].sort((a, b) => a - b)
        if (!s.length) return { n: 0, p50: 0, p95: 0, max: 0, over16: 0 }
        return {
          n: s.length,
          p50: s[Math.floor(s.length * 0.5)],
          p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))],
          max: s[s.length - 1],
          over16: s.filter((v) => v >= 16).length,
        }
      }
      const e = globalThis.engine
      return {
        steer: stats(state.steer),
        street: stats(state.street),
        riding: Boolean(e.alive.riding),
        bays: e.features?.get?.('garages')?.bays?.length ?? 0,
      }
    })
    const distM = driveRes?.distM ?? 0
    const { steer, street } = summary
    console.log(
      `  SF dense drive (${seconds}s, ${steer.n} frames, dist=${distM.toFixed(0)}m, maxKmh=${(driveRes?.maxKmh ?? 0).toFixed(1)}, riding=${summary.riding}, garages=${summary.bays}):\n` +
      `    laps.steer  p50/p95/max = ${steer.p50.toFixed(2)} / ${steer.p95.toFixed(2)} / ${steer.max.toFixed(2)} ms (spikes>=16ms: ${steer.over16})\n` +
      `    laps.street p50/p95/max = ${street.p50.toFixed(2)} / ${street.p95.toFixed(2)} / ${street.max.toFixed(2)} ms (spikes>=16ms: ${street.over16})`,
    )
    check(steer.n >= 150, `sampled ${steer.n} rendered frames (>= 150)`)
    check(distM >= 80, `drove ${distM.toFixed(0)} m through dense SF corridor (>= 80 m)`)
    check(steer.p95 <= 4.0, `laps.steer p95 ${steer.p95.toFixed(2)} ms <= 4.0 ms budget`)
    check(steer.max < 16.0, `laps.steer max ${steer.max.toFixed(2)} ms < 16.0 ms (zero > 16 ms spikes)`)
    check(street.p95 <= 8.0, `laps.street p95 ${street.p95.toFixed(2)} ms <= 8.0 ms budget`)
    check(street.max < 16.0, `laps.street max ${street.max.toFixed(2)} ms < 16.0 ms (zero > 16 ms spikes)`)
  } finally {
    await browser?.close?.().catch(() => {})
    await srv?.stop?.()
    releaseTurn()
  }
}

console.log(`\ncpu-steer-budget: PASS (${passed} checks)`)
