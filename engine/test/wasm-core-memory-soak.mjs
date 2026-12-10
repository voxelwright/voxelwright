// Headless 3-core phone-tier Wasm memory streaming soak & regression gate (#544).
//
// Exercises all three phone `core.wasm` instances side-by-side over 5.0 km of sloped SF-style Bay streaming
// (zero GPU, deterministic in CI):
//   1. `worker` (`fine_cells(1)`, `lod=0..3` over sloped roads that trigger `coarse_grade_rows`, plus coarse
//      ball/run edits): guards against `Scratch::fine` 2x Vec doubling, 4x redundant shift-3 grade runs,
//      and dense 7 MB `occ`/`emptied`/`cleared` scratch retention.
//   2. `main` (`world_budget(2, 8, ...)`, `fine_faces_smooth(180, 64, 88, 5)` car meshing, `merge_rows`,
//      sliced `nav_upkeep` with street edits, `world_solid_box`, and Bay L0/L1 LRU): guards against 23+ MB
//      dead `FineBuf` scratch retention, per-tile nav `Region` + 512 KB slab `dlmalloc` churn, and unbounded
//      `Ground` sector allocation fragmentation.
//   3. `mover` (`world_budget(2, 16, ...)`, Bay L0/L1 LRU, `world_regrow`, periodic `bodies_blast`,
//      `bodies_advance`, and `world_solid_box`): guards against `Ground::kept`/`Ground::sectors` churn and
//      persistent linear-memory slope across multi-km driving.
//
// Run: node engine/test/wasm-core-memory-soak.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { nearInTurn } from '../page/near-in-turn.ts'
import { wasmView } from '../page/wasm.ts'

const wasmPath = process.env.VW_CORE_WASM || fileURLToPath(new URL('../page/core.wasm', import.meta.url))
const wasmBytes = readFileSync(wasmPath)
const wasmMod = new WebAssembly.Module(wasmBytes)
const makeCore = () => new WebAssembly.Instance(wasmMod, {}).exports

const MB = 1048576
const mb = (c) => c.memory.buffer.byteLength / MB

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

function makeSlopedBayPack({ gx0, gz0, gstep, gw, tstep, tw, buildingsCount = 220, slopeSeed = 0 }) {
  const samples = tw * tw
  const nb = buildingsCount
  const vpb = 4
  const nv = nb * vpb
  const nt = gstep === 10 ? 120 : 0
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

  // Continuous sloped hill terrain so `coarse_grade_rows` fires on streets at lod=1..2 (#544, #1114).
  const gxSlope = 0.75 + (slopeSeed % 3) * 0.2
  const gzSlope = 0.55 + ((slopeSeed >> 1) % 3) * 0.15
  let off = 64
  for (let j = 0; j < gw; j++) {
    for (let i = 0; i < gw; i++) {
      const h = 40 + Math.round(i * gxSlope + j * gzSlope + 10 * Math.sin((i + slopeSeed) * 0.08))
      dv.setInt16(off + (j * gw + i) * 2, h, true)
    }
  }
  off += gw * gw * 2
  // Wide arterial roads + dense blocks so both coarse road grading and nav/ground caches stay active.
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++) {
      const idx = j * tw + i
      const isRoad = (i % 32) < 14 || (j % 32) < 14
      const baseH = 40 + Math.round(((i * tstep) / gstep) * gxSlope + ((j * tstep) / gstep) * gzSlope)
      const h = isRoad ? baseH : baseH + ((((i >> 4) + (j >> 4)) % 5 === 0) ? 320 : 140)
      dv.setInt16(off + idx * 2, h, true)
    }
  }
  off += samples * 2
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++) {
      const idx = j * tw + i
      const isRoad = (i % 32) < 14 || (j % 32) < 14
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
    const x0 = gx0 + gx * cellW + 24
    const z0 = gz0 + gz * cellW + 24
    const w = Math.max(40, cellW - 56)
    const first = bi * vpb
    dv.setInt32(bOff + bi * 24 + 0, first, true)
    dv.setInt32(bOff + bi * 24 + 4, vpb, true)
    dv.setInt32(bOff + bi * 24 + 8, 8 | (24 << 8), true)
    dv.setInt32(bOff + bi * 24 + 12, 9 | (20 << 8), true)
    const style = 32 | (32 << 8) | ((bi % 11 === 0) ? (1 << 19) : 0)
    dv.setInt32(bOff + bi * 24 + 16, style, true)
    dv.setInt32(bOff + bi * 24 + 20, 60, true)
    for (let k = 0; k < vpb; k++) {
      const vo = vOff + (first + k) * 12
      const cx = k === 0 || k === 3 ? x0 : x0 + w
      const cz = k === 0 || k === 1 ? z0 : z0 + w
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
    dv.setInt32(off + ti * 16 + 8, 120, true)
    dv.setInt32(off + ti * 16 + 12, 3, true)
  }
  return new Uint8Array(buf)
}

function linearSlopePerKm(points) {
  const n = points.length
  const mx = points.reduce((a, p) => a + p.km, 0) / n
  const my = points.reduce((a, p) => a + p.mb, 0) / n
  let cov = 0
  let vx = 0
  for (const p of points) {
    const dx = p.km - mx
    cov += dx * (p.mb - my)
    vx += dx * dx
  }
  return vx > 1e-9 ? cov / vx : 0
}

function makeLru(cap) {
  const held = new Map()
  return (core, key, pack, x0, z0, gstep) => {
    if (held.has(key)) {
      const v = held.get(key)
      held.delete(key)
      held.set(key, v)
      return
    }
    while (held.size >= cap) {
      const oldestKey = held.keys().next().value
      const old = held.get(oldestKey)
      core.bay_drop(old.x0, old.z0, old.gstep)
      held.delete(oldestKey)
    }
    const ptr = core.bay_room(pack.byteLength)
    wasmView(Uint8Array, core.memory, ptr, pack.byteLength).set(pack)
    core.bay_load(pack.byteLength)
    held.set(key, { x0, z0, gstep })
  }
}

// ── 1. FineBuf scratch release & honest core_mem_stat(7) accounting ──
console.log('\n1. FineBuf transient scratch release after car-sized fine_faces_smooth')
const mainCore = makeCore()
mainCore.bay_begin()
mainCore.world_budget(2, 8, 64, 128)
{
  const w = 180, h = 64, d = 88, n = w * h * d
  const ptr = mainCore.fine_cells_room(n)
  const cells = wasmView(Uint16Array, mainCore.memory, ptr, n)
  for (let y = 10; y < 50; y++) {
    for (let z = 12; z < 76; z++) {
      for (let x = 16; x < 164; x++) {
        if (y === 10 || y === 49 || z === 12 || z === 75 || x === 16 || x === 163) {
          cells[(y * d + z) * w + x] = 12 | (40 << 8)
        }
      }
    }
  }
  const faces = mainCore.fine_faces_smooth(w, h, d, 5)
  const fineBufMb = mainCore.core_mem_stat(7) / MB
  const mainAfterSmoothMb = mb(mainCore)
  check(faces > 1000, `fine_faces_smooth produced ${faces} faces`)
  check(fineBufMb <= 5.0, `FineBuf retained heap <= 5.0 MB after smooth mesh (got ${fineBufMb.toFixed(2)} MB)`)
  // Re-run a second car mesh to prove released scratch is reused in-place with zero extra linear-memory growth.
  mainCore.fine_faces_smooth(w, h, d, 5)
  const mainAfterSecondMb = mb(mainCore)
  check(
    mainAfterSecondMb <= mainAfterSmoothMb + 0.5,
    `second fine_faces_smooth reuses freed heap cleanly (${mainAfterSmoothMb.toFixed(2)} -> ${mainAfterSecondMb.toFixed(2)} MB)`,
  )
}

// `sector_top8` reads the finer cells of the sector just made, so they outlive `make_sector` however many there are.
{
  const core = makeCore()
  core.fine_cells(1)
  // The bottom quarter of 40 x 40 cells, high in the air: 1600 finer blocks, past the 1024 kept between sectors.
  const y = 20 * 64
  const runs = []
  for (let z = 0; z < 160; z++) runs.push(0, 160, y * 4, z, 8)
  const words = Int32Array.from([3, runs.length / 5, ...runs])
  const at = core.edits_room(words.length)
  wasmView(Int32Array, core.memory, at, words.length).set(words)
  core.make_sector(0, 20, 0, 0)
  check(core.fine_refused() === 0, 'the sector of 1600 finer blocks is taken')
  const top = core.sector_top8(0, 0, 0, 64) >>> 16
  check(top === 3, `sector_top8 reads the finer top after make_sector (got ${top}, want 3; a whole cell reads 9)`)
}

// A phone's page loads one place at a time, and each caller hears back only once its own place is in.
{
  const asked = [], gates = [], heard = []
  const near = nearInTurn((_core, x, z) => { asked.push(`${x},${z}`); return new Promise((r) => gates.push(r)) })
  const core = {}
  let finished = 0
  const ask = (name, x, z, follow) => void near(core, x, z, follow).then(() => heard.push(`${name}@${finished}`))
  ask('eye', 0, 0, true)
  ask('host', 5000, 0)
  ask('own', 0, 9000)
  ask('tickA', 100, 0, true)
  ask('tickB', 200, 0, true)
  ask('hostAgain', 5000, 0)
  let most = 0
  for (;;) {
    await new Promise((r) => setImmediate(r))
    most = Math.max(most, gates.length)
    const done = gates.shift()
    if (!done) break
    finished++
    done(true)
  }
  check(most === 1, `one load at a time (saw ${most})`)
  check(asked.join(' ') === '0,0 5000,0 0,9000 200,0', `each destination is loaded, and only the newest follow-the-eye place (loaded ${asked.join(' ')})`)
  check(heard.join(' ') === 'eye@1 host@2 hostAgain@2 own@3 tickA@4 tickB@4', `each caller hears back after its own place (${heard.join(' ')})`)
}

// ── 2. 5.0 km 3-core phone streaming soak (worker + main + mover) ──
console.log('\n2. 5.0 km phone 3-core streaming soak (worker + main + mover)')
const workerCore = makeCore()
workerCore.bay_begin()
workerCore.fine_cells(1)

const moverCore = makeCore()
moverCore.bay_begin()
moverCore.world_budget(2, 16, 64, 128)

const wL0 = makeLru(4), wL1 = makeLru(3)
const mL0 = makeLru(4), mL1 = makeLru(3)
const mvL0 = makeLru(4), mvL1 = makeLru(3)

const L0_SPAN = 2500
const L1_SPAN = 10000
const TILES = 24 // 24 * 250 m = 6.0 km total (1.0 km warmup + 5.0 km steady-state measurement)
const ORIGIN_X = 517500
const ORIGIN_Z = 660000

const wSamples = []
const mSamples = []
const mvSamples = []
const totalSamples = []
let navDone = 0

for (let i = 0; i < TILES; i++) {
  const x0 = ORIGIN_X + i * L0_SPAN
  const z0 = ORIGIN_Z + (i % 2) * L0_SPAN
  const l0Pack = makeSlopedBayPack({
    gx0: x0,
    gz0: z0,
    gstep: 10,
    gw: 251,
    tstep: 10,
    tw: 250,
    buildingsCount: 200 + (i % 5) * 20,
    slopeSeed: i,
  })
  const l1x0 = Math.floor(x0 / L1_SPAN) * L1_SPAN
  const l1z0 = Math.floor(z0 / L1_SPAN) * L1_SPAN
  const l1Key = `${l1x0},${l1z0}`
  const l1Pack = makeSlopedBayPack({
    gx0: l1x0,
    gz0: l1z0,
    gstep: 160,
    gw: 63,
    tstep: 40,
    tw: 250,
    buildingsCount: 140,
    slopeSeed: i,
  })
  const l0Key = `${x0},${z0}`

  wL0(workerCore, l0Key, l0Pack, x0, z0, 10)
  wL1(workerCore, l1Key, l1Pack, l1x0, l1z0, 160)
  mL0(mainCore, l0Key, l0Pack, x0, z0, 10)
  mL1(mainCore, l1Key, l1Pack, l1x0, l1z0, 160)
  mvL0(moverCore, l0Key, l0Pack, x0, z0, 10)
  mvL1(moverCore, l1Key, l1Pack, l1x0, l1z0, 160)

  const cx = x0 + 1250
  const cz = z0 + 1250
  const g = workerCore.ground_at(cx, cz)
  const sx = Math.floor(cx / 64)
  const sy = Math.floor(g / 64)
  const sz = Math.floor(cz / 64)

  // Worker: build fine + coarse sectors (lod=0..3) with ball + run edits over sloped streets.
  const workerEdits = [
    0, cx, g + 8, cz, 14, 0,
    1, 4,
    cx - 24, cx + 24, g + 2, cz, 1,
    cx - 24, cx + 24, g + 3, cz + 1, 2,
    cx - 18, cx + 18, g + 4, cz + 2, 3,
    cx - 12, cx + 12, g + 5, cz + 3, 4,
  ]
  const wep = workerCore.edits_room(workerEdits.length)
  wasmView(Int32Array, workerCore.memory, wep, workerEdits.length).set(workerEdits)
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      workerCore.make_sector(sx + dx, sy, sz + dz, 0)
    }
  }
  for (const lod of [1, 2, 3]) {
    for (let dz = 0; dz <= 1; dz++) {
      for (let dx = 0; dx <= 1; dx++) {
        workerCore.make_sector((sx >> lod) + dx, sy >> lod, (sz >> lod) + dz, lod)
      }
    }
  }

  // Main: merge_rows + regrow + street edit + sliced nav_upkeep + world_solid_box.
  const mep = mainCore.edits_room(workerEdits.length)
  wasmView(Int32Array, mainCore.memory, mep, workerEdits.length).set(workerEdits)
  mainCore.merge_rows(1, cx - 256, cx + 256, cz - 256, cz + 256)
  mainCore.world_regrow(x0 - 96, z0 - 96, x0 + L0_SPAN + 96, z0 + L0_SPAN + 96)
  mainCore.world_set_focus(cx, cz)
  const navEdit = [0, cx, g + 8, cz, 14, 0]
  const nep = mainCore.edits_room(navEdit.length)
  wasmView(Int32Array, mainCore.memory, nep, navEdit.length).set(navEdit)
  mainCore.world_edit(-1)
  for (let s = 0; s < 14; s++) navDone += mainCore.nav_upkeep(cx, cz, 4, 262144)
  mainCore.world_solid_box(cx - 24, g - 4, cz - 24, cx + 24, g + 24, cz + 24)

  // Mover: regrow + periodic blasts + physics steps + collision box queries.
  moverCore.world_regrow(x0 - 96, z0 - 96, x0 + L0_SPAN + 96, z0 + L0_SPAN + 96)
  moverCore.world_set_focus(cx, cz)
  if (i % 3 === 0) {
    moverCore.bodies_blast(cx, g + 8, cz, 14, -1, 0)
    for (let s = 0; s < 12; s++) moverCore.bodies_advance(1 / 60)
  }
  moverCore.world_solid_box(cx - 32, g - 4, cz - 32, cx + 32, g + 24, cz + 32)

  // Record samples after 1.0 km (4 tiles) warmup so initial cache fill does not mask persistent drift.
  if (i >= 4) {
    const km = (i - 4) * 0.25
    const wm = mb(workerCore)
    const mm = mb(mainCore)
    const mvm = mb(moverCore)
    wSamples.push({ km, mb: wm })
    mSamples.push({ km, mb: mm })
    mvSamples.push({ km, mb: mvm })
    totalSamples.push({ km, mb: wm + mm + mvm })
  }
}

const wSlope = linearSlopePerKm(wSamples)
const mSlope = linearSlopePerKm(mSamples)
const mvSlope = linearSlopePerKm(mvSamples)
const totalSlope = linearSlopePerKm(totalSamples)

const wEnd = wSamples[wSamples.length - 1].mb
const mEnd = mSamples[mSamples.length - 1].mb
const mvEnd = mvSamples[mvSamples.length - 1].mb
const totalStart = totalSamples[0].mb
const totalEnd = totalSamples[totalSamples.length - 1].mb

console.log(
  `  worker: ${wSamples[0].mb.toFixed(2)} -> ${wEnd.toFixed(2)} MB (slope ${wSlope.toFixed(3)} MB/km)`,
)
console.log(
  `  main  : ${mSamples[0].mb.toFixed(2)} -> ${mEnd.toFixed(2)} MB (slope ${mSlope.toFixed(3)} MB/km, nav_tiles=${mainCore.nav_tile_count()})`,
)
console.log(
  `  mover : ${mvSamples[0].mb.toFixed(2)} -> ${mvEnd.toFixed(2)} MB (slope ${mvSlope.toFixed(3)} MB/km)`,
)
console.log(
  `  TOTAL : ${totalStart.toFixed(2)} -> ${totalEnd.toFixed(2)} MB (slope ${totalSlope.toFixed(3)} MB/km over 5.0 km)`,
)

check(wSlope <= 1.0, `worker steady-state slope <= 1.0 MB/km (got ${wSlope.toFixed(3)} MB/km)`)
check(wEnd <= 32.0, `worker end linear memory <= 32.0 MB with fine_cells(1) + edits (got ${wEnd.toFixed(2)} MB)`)
check(mSlope <= 1.5, `main steady-state slope <= 1.5 MB/km (got ${mSlope.toFixed(3)} MB/km)`)
check(mEnd <= 40.0, `main end linear memory <= 40.0 MB after car smooth mesh + nav_upkeep (got ${mEnd.toFixed(2)} MB)`)
check(navDone > 0, `main nav_upkeep finished tiles over the drive (${navDone})`)
check(mainCore.nav_tile_count() <= 128, `main phone nav tile count <= 128 (got ${mainCore.nav_tile_count()})`)
check(mvSlope <= 2.0, `mover steady-state slope <= 2.0 MB/km (got ${mvSlope.toFixed(3)} MB/km)`)
check(
  totalSlope <= 3.0,
  `combined wasmCore steady-state slope <= 3.0 MB/km vs <= 5.0 MB/km #544 budget (got ${totalSlope.toFixed(3)} MB/km)`,
)

console.log(`\nwasm-core-memory-soak: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
