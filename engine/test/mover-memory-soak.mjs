// Deterministic phone-tier Wasm mover memory soak & regression gate (#541, refs #431).
//
// Exercises the exact `wasmMover` loop that grew 22.3 -> 64.6 MB (+3.4 MB/km, R^2=0.92) in the
// 5-minute ROG Ally phone drive-soak after PR #558:
//   - 5.0 km SF-style driving with variable-size L0 (4-pack LRU) and L1 (3-pack LRU) Bay packs,
//   - Periodic pile-up car spawns/vanishes, shockwaves, building & 48 m high-rise blasts, fire,
//     and time-sliced `SupportJob` / `Far` / `TallFar` collapse waves,
//   - Distant `Edit::Runs` index pruning (`sector_edits` / `col_edits`),
//   - Non-stepping `wasmPage` `Ground::latest` bound,
//   - Empty `PRUNED_WORDS` replay safety at large SF origins.
//
// Run: node engine/test/mover-memory-soak.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { wasmView } from '../page/wasm.ts'

const wasmPath = fileURLToPath(new URL('../page/core.wasm', import.meta.url))
const wasmBytes = readFileSync(wasmPath)
const MB = 1048576
const mb = (n) => (n / MB).toFixed(2)

let passed = 0
let failed = 0
const check = (cond, msg) => {
  if (cond) {
    console.log(`  ok   ${msg}`)
    passed++
  } else {
    console.error(`  FAIL ${msg}`)
    failed++
  }
}

function makeBayPack({ gx0, gz0, gstep, gw, tstep, tw, buildingsCount = 240, tallEvery = 12, extraVerts = 0 }) {
  const samples = tw * tw
  const nb = buildingsCount
  const vpb = 4 + extraVerts
  const nv = nb * vpb
  const nt = gstep === 10 ? 180 : 0
  const total = 64 + gw * gw * 2 + samples * 4 + nb * 24 + nv * 12 + nt * 16
  const buf = new ArrayBuffer(total)
  const dv = new DataView(buf)
  const u8 = new Uint8Array(buf)
  dv.setInt32(0, 0x31594142, true)
  dv.setInt32(16, gstep, true)
  dv.setInt32(20, gw, true)
  dv.setInt32(24, gx0, true)
  dv.setInt32(28, gz0, true)
  dv.setInt32(32, tstep, true)
  dv.setInt32(36, tw, true)
  dv.setInt32(40, gx0, true)
  dv.setInt32(44, gz0, true)
  dv.setInt32(48, nb, true)
  dv.setInt32(52, nv, true)
  dv.setInt32(56, nt, true)
  dv.setInt32(60, 0, true)

  let off = 64
  for (let i = 0; i < gw * gw; i++) dv.setInt16(off + i * 2, 60 + ((i * 7) % 16), true)
  off += gw * gw * 2
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++) {
      const idx = j * tw + i
      const isRoad = (i % 40) < 12 || (j % 40) < 12
      const h = isRoad ? 60 : (((i >> 4) + (j >> 4)) % 5 === 0 ? 480 : 220)
      dv.setInt16(off + idx * 2, h, true)
    }
  }
  off += samples * 2
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++) {
      const idx = j * tw + i
      const isRoad = (i % 40) < 12 || (j % 40) < 12
      u8[off + idx] = isRoad ? 1 : 3
    }
  }
  off += samples
  u8.fill(24, off, off + samples)
  off += samples

  const span = (gw - 1) * gstep
  const gridN = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, nb))))
  const cellW = Math.floor(span / gridN)
  const bOff = off
  const vOff = off + nb * 24
  for (let bi = 0; bi < nb; bi++) {
    const gx = bi % gridN
    const gz = Math.floor(bi / gridN)
    const x0 = gx0 + gx * cellW + 20
    const z0 = gz0 + gz * cellW + 20
    const w = Math.max(40, cellW - 50)
    const first = bi * vpb
    dv.setInt32(bOff + bi * 24 + 0, first, true)
    dv.setInt32(bOff + bi * 24 + 4, vpb, true)
    dv.setInt32(bOff + bi * 24 + 8, 8 | (24 << 8), true)
    dv.setInt32(bOff + bi * 24 + 12, 9 | (20 << 8), true)
    const style = 32 | (32 << 8) | ((bi % tallEvery === 0) ? (1 << 19) : 0)
    dv.setInt32(bOff + bi * 24 + 16, style, true)
    dv.setInt32(bOff + bi * 24 + 20, 60, true)
    for (let k = 0; k < vpb; k++) {
      const vo = vOff + (first + k) * 12
      const cx = k === 0 ? x0 : k === 1 ? x0 + w : k === 2 ? x0 + w : x0
      const cz = k === 0 ? z0 : k === 1 ? z0 : k === 2 ? z0 + w : z0 + w
      dv.setInt32(vo + 0, cx, true)
      dv.setInt32(vo + 4, cz, true)
      dv.setInt32(vo + 8, k === vpb - 1 ? 7 : 3, true)
    }
  }
  off = vOff + nv * 12
  for (let ti = 0; ti < nt; ti++) {
    const tx = gx0 + ((ti * 137) % span)
    const tz = gz0 + ((ti * 293) % span)
    dv.setInt32(off + ti * 16 + 0, tx, true)
    dv.setInt32(off + ti * 16 + 4, tz, true)
    dv.setInt32(off + ti * 16 + 8, 130, true)
    dv.setInt32(off + ti * 16 + 12, 3, true)
  }
  return new Uint8Array(buf)
}

function makeCarShape() {
  const sx = 42, sy = 14, sz = 20
  const cells = new Int32Array(sx * sy * sz)
  for (let y = 1; y < sy - 1; y++) {
    for (let z = 1; z < sz - 1; z++) {
      for (let x = 1; x < sx - 1; x++) {
        if (y <= 5 || (x >= 10 && x <= 30 && y <= 11)) cells[x + sx * (z + sz * y)] = 10 | (30 << 8)
      }
    }
  }
  return { cells, size: [sx, sy, sz] }
}

const carMotor = new Float32Array([
  0, 0.85, 220, 260, 0.55, 0, 0, 0, 1, 0, 1,
  8, 1, 3, 5, 1, 0,
  8, 1, 16, 5, 1, 0,
  33, 1, 3, 5, 0, 1,
  33, 1, 16, 5, 0, 1,
])

function linearSlopePerKm(points) {
  const n = points.length
  const mx = points.reduce((a, p) => a + p.km, 0) / n
  const my = points.reduce((a, p) => a + p.mb, 0) / n
  let cov = 0, vx = 0
  for (const p of points) {
    const dx = p.km - mx
    cov += dx * (p.mb - my)
    vx += dx * dx
  }
  return vx > 1e-9 ? cov / vx : 0
}

// ── 1. 5.0 km Phone Drive + Bay + Blasts + Fire + Far/TallFar Soak ──
console.log('\n1. Phone-tier 5.0 km wasmMover drive-soak (Bay L0/L1 + traffic + rockets + high-rises)')
{
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  core.bay_begin()
  core.world_budget(2, 16, 48, 1200)

  let clock = 0
  const heldL0 = new Map()
  const heldL1 = new Map()
  const loadL0 = (tx, tz) => {
    const key = `${tx}_${tz}`
    if (heldL0.has(key)) { heldL0.get(key).used = ++clock; return }
    while (heldL0.size >= 4) {
      let oldestK = null, oldestU = Infinity
      for (const [k, v] of heldL0) if (v.used < oldestU) { oldestU = v.used; oldestK = k }
      const old = heldL0.get(oldestK)
      heldL0.delete(oldestK)
      core.bay_drop(old.x0, old.z0, 10)
    }
    const x0 = tx * 2500, z0 = tz * 2500
    const h = Math.abs((tx * 73856093) ^ (tz * 19349663))
    const bytes = makeBayPack({ gx0: x0, gz0: z0, gstep: 10, gw: 251, tstep: 5, tw: 501, buildingsCount: 120 + (h % 360), extraVerts: (h >> 4) % 8 })
    const ptr = core.bay_room(bytes.length)
    wasmView(Uint8Array, core.memory, ptr, bytes.length).set(bytes)
    core.bay_load()
    core.world_regrow(x0 - 96, z0 - 96, x0 + 2500 + 96, z0 + 2500 + 96)
    heldL0.set(key, { x0, z0, used: ++clock })
  }
  const loadL1 = (tx, tz) => {
    const key = `${tx}_${tz}`
    if (heldL1.has(key)) { heldL1.get(key).used = ++clock; return }
    while (heldL1.size >= 3) {
      let oldestK = null, oldestU = Infinity
      for (const [k, v] of heldL1) if (v.used < oldestU) { oldestU = v.used; oldestK = k }
      const old = heldL1.get(oldestK)
      heldL1.delete(oldestK)
      core.bay_drop(old.x0, old.z0, 20)
    }
    const x0 = tx * 10000, z0 = tz * 10000
    const bytes = makeBayPack({ gx0: x0, gz0: z0, gstep: 20, gw: 501, tstep: 20, tw: 501, buildingsCount: 0 })
    const ptr = core.bay_room(bytes.length)
    wasmView(Uint8Array, core.memory, ptr, bytes.length).set(bytes)
    core.bay_load()
    heldL1.set(key, { x0, z0, used: ++clock })
  }
  const ensureBay = (x, z) => {
    for (let tz = Math.floor((z - 1196) / 2500); tz <= Math.floor((z + 1195) / 2500); tz++) {
      for (let tx = Math.floor((x - 1196) / 2500); tx <= Math.floor((x + 1195) / 2500); tx++) loadL0(tx, tz)
    }
    for (let tz = Math.floor((z - 1000) / 10000); tz <= Math.floor((z + 999) / 10000); tz++) {
      for (let tx = Math.floor((x - 1000) / 10000); tx <= Math.floor((x + 999) / 10000); tx++) loadL1(tx, tz)
    }
  }

  const carShape = makeCarShape()
  const spawnCar = (x, y, z) => {
    let ptr = core.edits_room(carShape.cells.length)
    wasmView(Int32Array, core.memory, ptr, carShape.cells.length).set(carShape.cells)
    core.living_spawn(carShape.size[0], carShape.size[1], carShape.size[2], x, y, z, 0)
    const id = core.living_last()
    ptr = core.edits_room(carMotor.length)
    wasmView(Float32Array, core.memory, ptr, carMotor.length).set(carMotor)
    core.living_motor(id, carMotor.length)
    return id
  }

  const startX = 500_000, startZ = 600_000
  ensureBay(startX, startZ)
  const playerCar = spawnCar(startX, 80, startZ)
  const ambientCars = []
  let peakBits = 0
  let peakKeptCells = 0
  let peakKeptTotal = 0
  let peakRested = 0
  let peakGroundEdits = 0
  const samples = []

  const observe = () => {
    peakBits = Math.max(peakBits, core.core_mem_stat(4))
    peakKeptCells = Math.max(peakKeptCells, core.core_mem_stat(5))
    peakKeptTotal = Math.max(peakKeptTotal, core.core_mem_stat(18))
    peakRested = Math.max(peakRested, core.core_mem_stat(19))
    peakGroundEdits = Math.max(peakGroundEdits, core.core_mem_stat(3))
  }

  for (let seg = 1; seg <= 50; seg++) {
    const x = startX + seg * 1000
    const z = startZ + ((seg % 4) - 2) * 200
    ensureBay(x, z)
    core.world_set_focus?.(x, z)
    core.living_place(playerCar, x, 72, z, 0, 0, 0, 1)
    core.living_drive(playerCar, 1, 0, 0, 0, 0)
    ambientCars.push(spawnCar(x + 120, 74, z + 30))
    while (ambientCars.length > 6) core.living_vanish(ambientCars.shift())
    for (let f = 0; f < 15; f++) {
      core.bodies_advance(1 / 30)
      observe()
    }
    if (seg % 2 === 0) {
      for (let r = 0; r < 3; r++) {
        core.shockwave_blast(x + 80 + r * 20, 68, z + 20, 48, 120, 24)
        core.bodies_blast(x + 80 + r * 20, 68, z + 20, 14, -1, 1)
      }
      for (let r = 0; r < 2; r++) {
        core.bodies_blast(x + 120, 110 + r * 40, z + 100, 22, -1, 1)
      }
      // Exercise empty PRUNED_WORDS edit replay at SF origin coordinates.
      const ptr = core.edits_room(2)
      wasmView(Int32Array, core.memory, ptr, 2).set([2, 0])
      core.world_edit(-1)
      for (let f = 0; f < 30; f++) {
        core.bodies_advance(1 / 30)
        observe()
      }
    }
    if (seg % 5 === 0) {
      const km = seg * 0.1
      const wasmMb = core.memory.buffer.byteLength / MB
      samples.push({ km, mb: wasmMb })
      console.log(`  km=${km.toFixed(1)}: wasm=${wasmMb.toFixed(2)}MB packs=${mb(core.core_mem_stat(1))}MB gEdits=${mb(core.core_mem_stat(3))}MB bits=${core.core_mem_stat(4)} kept=${core.core_mem_stat(5)}/${core.core_mem_stat(18)} rested=${core.core_mem_stat(19)} supScr=${mb(core.core_mem_stat(14))}MB`)
    }
  }

  const steady = samples.filter((s) => s.km >= 1.0)
  const postWarmup = samples.filter((s) => s.km >= 0.5)
  const slope = linearSlopePerKm(steady)
  const slope05 = linearSlopePerKm(postWarmup)
  const startMb = steady[0].mb
  const endMb = steady.at(-1).mb
  const peakWasmMb = Math.max(...samples.map((s) => s.mb))
  const finalSupScr = core.core_mem_stat(14)
  check(slope <= 1.0, `steady-state wasmMover slope km 1.0..5.0 <= +1.00 MB/km (got ${slope >= 0 ? '+' : ''}${slope.toFixed(2)} MB/km, ${startMb.toFixed(2)} -> ${endMb.toFixed(2)} MB)`)
  check(slope05 <= 1.0, `post-warmup wasmMover slope km 0.5..5.0 <= +1.00 MB/km (got ${slope05 >= 0 ? '+' : ''}${slope05.toFixed(2)} MB/km, ${postWarmup[0].mb.toFixed(2)} -> ${endMb.toFixed(2)} MB)`)
  check(peakWasmMb <= 44.0, `peak wasmMover <= 44.00 MB across 5.0 km soak (got ${peakWasmMb.toFixed(2)} MB; pre-fix hit 53.19 MB)`)
  check(finalSupScr <= 16 * 1024, `phone SUPPORT_SCRATCH trimmed when idle <= 16 KB (got ${(finalSupScr / 1024).toFixed(1)} KB; pre-fix retained 7.6 MB)`)
  check(peakBits <= 32, `peak Ground Sector::Bits <= 32 during Far/blasts (got ${peakBits}; pre-fix hit 64)`)
  check(peakKeptCells <= 16, `peak Ground Kept::Cells <= 16 (got ${peakKeptCells})`)
  check(peakKeptTotal <= 128, `peak Ground::kept total entries (incl. Kept::Same) <= 128 (got ${peakKeptTotal})`)
  check(peakRested <= 256, `peak Bodies::rested length <= 256 (got ${peakRested}; origin/main leaked > 1000)`)
  check(peakGroundEdits <= 1.75 * MB, `peak Ground::edits payload <= 1.75 MB (got ${mb(peakGroundEdits)} MB)`)
}

// ── 2. Distant Edit::Runs Index Pruning & Non-Stepping Ground::latest Bound ──
console.log('\n2. Phone edit-index pruning and non-stepping Ground::latest bound')
{
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  core.world_budget(2, 16, 48, 1200)

  const pushRuns = (x, z, n = 4) => {
    const words = new Int32Array(2 + n * 5)
    words[0] = 1
    words[1] = n
    for (let i = 0; i < n; i++) {
      const o = 2 + i * 5
      words[o] = x + i * 2
      words[o + 1] = x + i * 2 + 2
      words[o + 2] = 14
      words[o + 3] = z
      words[o + 4] = 8
    }
    const ptr = core.edits_room(words.length)
    wasmView(Int32Array, core.memory, ptr, words.length).set(words)
    core.world_edit(-1)
  }

  // Push 800 distant Edit::Runs without calling bodies_advance (also tests non-stepping Ground::latest cap).
  for (let i = 0; i < 800; i++) {
    pushRuns(2_000 + i * 96, 2_000 + (i % 9) * 96, 2)
  }
  // Move focus 100 km east via nav_bake_area and push 5 nearby edits.
  core.nav_bake_area(100_000, 100_000, 1, 1)
  for (let i = 0; i < 5; i++) {
    pushRuns(100_000 + i * 8, 100_000, 2)
  }
  const idxKeys = core.core_mem_stat(17)
  const idxBytes = core.core_mem_stat(8)
  const gEdits = core.core_mem_stat(3)
  check(idxKeys <= 320, `phone pruning clears distant sector_edits/col_edits keys <= 320 (got ${idxKeys}; origin/main leaked 1600+)`)
  check(idxBytes <= 128 * 1024, `phone edit-index heap <= 128 KB after pruning (got ${(idxBytes / 1024).toFixed(1)} KB)`)
  check(gEdits <= 256 * 1024, `non-stepping Ground::edits + Ground::latest stays <= 256 KB after 805 edits (got ${(gEdits / 1024).toFixed(1)} KB)`)
}

console.log(`\nmover-memory-soak: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
