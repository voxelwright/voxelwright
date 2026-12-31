// Headless 3-core phone-tier destructive driving memory gate (#544).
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
//   3. `mover` (`world_budget(2, 16, ...)`, Bay L0/L1 LRU, `world_regrow`, periodic blasts,
//      ballistic rockets, opposing traffic, and car swaps): guards against retained solver edits,
//      `Ground::kept`/`Ground::sectors` churn, and persistent linear-memory growth.
//
// Run: node engine/test/wasm-core-memory-soak.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nearInTurn } from '../page/near-in-turn.ts'
import { ball, boxes, rows, splitWideRemovals, stream } from '../page/edits.ts'
import { createToldScratch, readInto } from '../page/told.ts'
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

// Evict the whole incoming window's unwanted LRU entries before taking any pack, as Bay ground() does.
function streamCore(core, l0Reach, l1Reach, l1Cap = 2) {
  const held = [new Map(), new Map()]
  return (x, z) => {
    for (const [level, size, gstep, reach, cap] of [[0, 2500, 10, l0Reach + 96, 4], [1, 10000, 20, l1Reach, l1Cap]]) {
      const entries = held[level]
      const wanted = new Map()
      const x1 = reach > 0 ? x + reach - 1 : x
      const z1 = reach > 0 ? z + reach - 1 : z
      for (let tz = Math.floor((z - reach) / size); tz <= Math.floor(z1 / size); tz++) {
        for (let tx = Math.floor((x - reach) / size); tx <= Math.floor(x1 / size); tx++) {
          wanted.set(`${tx},${tz}`, { x0: tx * size, z0: tz * size })
        }
      }
      const missing = [...wanted].filter(([key]) => !entries.has(key))
      for (const [key, { x0, z0 }] of entries) {
        if (entries.size + missing.length <= cap) break
        if (wanted.has(key)) continue
        core.bay_drop(x0, z0, gstep)
        entries.delete(key)
      }
      for (const [key, region] of wanted) {
        if (!entries.delete(key)) {
          const { x0, z0 } = region
          const bytes = cookedPack(level, x0, z0)
          if (!bytes) continue
          const ptr = core.bay_room(bytes.byteLength)
          wasmView(Uint8Array, core.memory, ptr, bytes.byteLength).set(bytes)
          if (core.bay_load() < 0) throw new Error(`could not load ${level}/${key}`)
          if (level === 0) core.world_regrow(x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96)
        }
        entries.set(key, region)
      }
    }
  }
}

const cooker = makeCore()
const sfRelease = process.env.VW_SF_RELEASE
const sfManifest = sfRelease && JSON.parse(readFileSync(join(sfRelease, 'manifest.json'), 'utf8'))
if (sfRelease) {
  const bridges = readFileSync(join(sfRelease, '../../..', 'bay', 'bridges.bin'))
  wasmView(Uint8Array, cooker.memory, cooker.bay_room(bridges.length), bridges.length).set(bridges)
  if (cooker.bay_bridges() < 0) throw new Error('could not load SF bridges')
}
const cooked = new Map()
function cookedPack(level, x0, z0) {
  const key = `${level}/${x0},${z0}`
  const back = cooked.get(key)
  if (back) return back
  const tile = sfManifest && sfManifest.levels[level].tiles[`${x0 / sfManifest.levels[level].size}_${z0 / sfManifest.levels[level].size}`]
  if (sfRelease && !tile) return null
  const seed = ((x0 / 100) ^ (z0 / 100)) >>> 0
  const raw = sfRelease ? readFileSync(join(sfRelease, tile.path)) : level === 0
    ? makeSlopedBayPack({ gx0: x0, gz0: z0, gstep: 10, gw: 251, tstep: 5, tw: 532, buildingsCount: 75 + seed % 630, slopeSeed: seed })
    : makeSlopedBayPack({ gx0: x0, gz0: z0, gstep: 20, gw: 501, tstep: 20, tw: 508, buildingsCount: 300 + seed % 1400, slopeSeed: seed })
  wasmView(Uint8Array, cooker.memory, cooker.bay_room(raw.length), raw.length).set(raw)
  const length = cooker.bay_cook(0)
  if (length <= 0) throw new Error(`could not cook ${key}`)
  const bytes = wasmView(Uint8Array, cooker.memory, cooker.bay_cooked(), length).slice()
  cooked.set(key, bytes)
  return bytes
}

// ── 1. FineBuf scratch release & honest core_mem_stat(7) accounting ──
console.log('\n1. FineBuf transient scratch release after car-sized fine_faces_smooth')
{
  const mainCore = makeCore()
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

{
  const stale = {}, replacement = {}
  let release
  const near = nearInTurn((core) => core === stale ? new Promise((r) => { release = r }) : Promise.resolve(true))
  const pending = near(stale, 0, 0, true)
  let loaded = false
  const swapped = near(replacement, 0, 0).then((ok) => { loaded = ok })
  await new Promise((r) => setImmediate(r))
  check(loaded, 'replacement core loads while the retired core still waits for a tile')
  release(true)
  await Promise.all([pending, swapped])
}

// Phone-cap eviction also removes dirty work, so moving away from an edit cannot rebake an evicted tile.
{
  const core = makeCore()
  core.bay_begin()
  core.world_budget(2, 8, 48, 1200)
  core.nav_bake_area(0, 0, 1, 9)
  core.nav_mark_dirty(-64, -64, 128, 128)
  check(core.nav_dirty_count() === 9, 'all nine old nav tiles are queued before eviction')
  core.nav_bake_area(20_000, 20_000, 5, 121)
  check(core.nav_dirty_count() === 0, 'phone eviction drops dirty work for absent tiles')
}

// ── 2. 5.0 km 3-core phone streaming soak (worker + main + mover) ──
console.log('\n2. 5.0 km phone 3-core streaming soak (worker + main + mover)')
const workerCore = makeCore()
workerCore.bay_begin()
workerCore.fine_cells(1)

const moverCore = makeCore()
moverCore.bay_begin()
moverCore.world_budget(2, 10, 48, 1200)

const mainCore = makeCore()
mainCore.bay_begin()
mainCore.world_budget(2, 4, 48, 1200)

const loadMain = streamCore(mainCore, 1000, 0, 1)
const loadMover = streamCore(moverCore, 1100, 0, 1)
const loadWorker = streamCore(workerCore, 1000, 1000, 2)

const STEPS = 100, WARMUP = 10 // 5.0 km total, first 500 m for initial cache fill.
const ORIGIN_X = 517500
const ORIGIN_Z = 660000
// Real-release drive through the downtown start used by drive-soak, then south and west across the city.
const sfLine = [[526450, 667850], [528400, 669200], [530400, 672800], [528600, 677400], [520500, 681500], [510700, 685500], [502500, 695000], [492500, 702000], [480000, 703000]]
function sfAt(distance) {
  for (let i = 1; i < sfLine.length; i++) {
    const [x, z] = sfLine[i - 1], [nx, nz] = sfLine[i]
    const length = Math.hypot(nx - x, nz - z)
    if (distance <= length) return [Math.round(x + (nx - x) * distance / length), Math.round(z + (nz - z) * distance / length)]
    distance -= length
  }
  throw new Error('SF test route too short')
}
const probe = process.env.VW_SOAK_TRACE === '1'

const wSamples = []
const mSamples = []
const mvSamples = []
const totalSamples = []
let navDone = 0
let rockets = 0, rocketBursts = 0, strikes = 0, swaps = 0, solverEdits = 0
const editCounts = [[], []]

function meshSwap(core, variant) {
  const [w, h, d] = [[156, 57, 75], [180, 64, 88], [166, 73, 84]][variant % 3]
  const n = w * h * d
  const cells = wasmView(Uint16Array, core.memory, core.fine_cells_room(n), n)
  cells.fill(0)
  for (let y = 4; y < h - 4; y++) {
    const inset = y < h / 2 ? 6 : 22
    for (let z = 8; z < d - 8; z++) {
      const start = (y * d + z) * w
      if (y === 4 || y === Math.floor(h / 2) - 1 || y === h - 5 || z === 8 || z === d - 9) {
        cells.fill(12 | (40 << 8), start + inset, start + w - inset)
      } else {
        cells[start + inset] = cells[start + w - inset - 1] = 12 | (40 << 8)
      }
    }
  }
  if (!core.fine_faces_smooth(w, h, d, 5)) throw new Error('car swap produced no faces')
}

const writeEdits = (core, words) =>
  wasmView(Int32Array, core.memory, core.edits_room(words.length), words.length).set(words)

const toldScratch = createToldScratch()
function readMoverEdits(n, edits) {
  const out = wasmView(Uint32Array, moverCore.memory, moverCore.bodies_words(), n)
  const told = readInto(out, toldScratch)
  rocketBursts += told.bursts.filter(({ radius }) => radius === 25).length
  strikes += told.struck.filter(({ speed }) => speed > 40).length
  solverEdits += told.edits.length
  for (const { runs, box, boxes: boxed } of told.edits) {
    if (boxed) edits.push(boxes(runs, box))
    else if (runs[4] === 0) edits.push(...splitWideRemovals(runs, box))
    else edits.push(rows(runs, box))
  }
}

const traffic = []
function spawnCar(x, y, z) {
  const w = 42, h = 14, d = 20
  const cells = new Int32Array(w * h * d)
  for (let iy = 1; iy < h - 1; iy++) {
    for (let iz = 1; iz < d - 1; iz++) {
      for (let ix = 1; ix < w - 1; ix++) {
        if (iy <= 5 || (ix >= 10 && ix <= 30 && iy <= 11)) cells[ix + w * (iz + d * iy)] = 10 | (30 << 8)
      }
    }
  }
  writeEdits(moverCore, cells)
  moverCore.living_spawn(w, h, d, x, y, z, 0)
  const id = moverCore.living_last()
  const motor = Float32Array.of(
    0, 0.85, 220, 260, 0.55, 0, 0, 0, 1, 0, 1,
    8, 1, 3, 5, 1, 0, 8, 1, 16, 5, 1, 0, 33, 1, 3, 5, 0, 1, 33, 1, 16, 5, 0, 1,
  )
  wasmView(Float32Array, moverCore.memory, moverCore.edits_room(motor.length), motor.length).set(motor)
  moverCore.living_motor(id, motor.length)
  return id
}

let playerCar
for (let i = 0; i <= STEPS; i++) {
  const [cx, cz] = sfRelease ? sfAt(i * 500) : [ORIGIN_X + i * 500, ORIGIN_Z + Math.round(1300 * Math.sin(i * Math.PI / 40))]
  const beforeLoad = [mb(mainCore), mb(moverCore)]
  loadMain(cx, cz)
  loadMover(cx, cz)
  if (i % 5 === 0) loadWorker(cx, cz)
  const afterLoad = [mb(mainCore), mb(moverCore)]

  const g = mainCore.ground_at(cx, cz)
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
  if (i % 5 === 0) {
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
  }

  // Play the mover's edit stream back into page Ground as physics-bridge does. A building
  // strike adds rubble as well as a crater, so the page bakes edited cells around the same damage.
  mainCore.world_set_focus(cx, cz)
  moverCore.world_set_focus(cx, cz)
  if (i % 8 === 0) {
    if (playerCar) {
      moverCore.living_vanish(playerCar)
      swaps++
    }
    const beforeMesh = mb(mainCore)
    meshSwap(mainCore, i / 8)
    if (probe && mb(mainCore) !== beforeMesh) console.log(`  mesh at ${i}: ${beforeMesh} -> ${mb(mainCore)} MiB`)
    playerCar = spawnCar(cx, g + 7, cz)
  }
  moverCore.living_place(playerCar, cx, g + 5, cz, 0, 0, 0, 1)
  moverCore.living_drive(playerCar, 1, 0, 0, 0, 0)
  moverCore.living_kick(playerCar, 330, 0, 0)
  if (i % 2 === 0) {
    const oncoming = spawnCar(cx + 76, g + 7, cz)
    moverCore.living_kick(oncoming, -260, 0, 0)
    traffic.push(oncoming, spawnCar(cx + 98, g + 7, cz + 8))
    while (traffic.length > 8) moverCore.living_vanish(traffic.shift())
  }
  const edits = []
  mainCore.nav_flow_clear()
  if (i % 2 === 0) {
    const tx = cx + 70, tz = cz + 70
    const roof = moverCore.feet_at(tx, tz)
    const y = Math.max(g + 8, roof)
    moverCore.ballistics_fire(4, tx, y + 100, tz, 0, -1, 0)
    rockets++
    mainCore.nav_flow_add_threat(tx, y, tz, 350)
    // Pair each rocket with a separate ground blast. Without duplicate
    // rubble, a blast every 200 m fell short of the 500-edit workload.
    const ground = moverCore.feet_at(cx - 55, cz + 45)
    edits.push(ball(cx - 55, ground, cz + 45, 18, 0))
    readMoverEdits(moverCore.bodies_blast(cx - 55, ground, cz + 45, 18, -1, 1), edits)
  }
  for (let frame = 0; frame < 30; frame++) {
    readMoverEdits(moverCore.bodies_advance(1 / 60), edits)
    const x = cx + frame * 12
    navDone += mainCore.nav_upkeep(x, cz, i % 8 < 2 ? 4 : 1, 16000)
  }
  if (i % 2 === 0) mainCore.nav_flow_build()
  for (const edit of edits) {
    writeEdits(mainCore, edit.words)
    if (edit.words[0] !== 0 && mainCore.world_edit_transient) mainCore.world_edit_transient(-1)
    else mainCore.world_edit(-1)
  }
  const words = stream(edits)
  if (words.length > 0 && words.length <= 80_000) {
    writeEdits(mainCore, words)
    mainCore.merge_rows(1, cx - 256, cx + 256, cz - 256, cz + 256)
  }
  if (!mainCore.world_solid_box(cx - 24, g - 4, cz - 24, 2, 24, 14, 24)) {
    throw new Error('page solid box returned no samples')
  }
  if (!moverCore.world_solid_box(cx - 32, g - 4, cz - 32, 2, 32, 14, 32)) {
    throw new Error('mover solid box returned no samples')
  }

  // Measure the high-water mark after the first 500 m of driving.
  if (probe && (mb(mainCore) !== beforeLoad[0] || mb(moverCore) !== beforeLoad[1])) {
    const stats = (c) => [0, 1, 2, 3, 7, 8, 9, 10, 11, 12, 13, 14, 15].map((n) => Math.round(c.core_mem_stat(n) / (n === 0 ? 1 : 1024)))
    console.log(i, beforeLoad, afterLoad, [mb(mainCore), mb(moverCore)], stats(mainCore), stats(moverCore), mainCore.nav_tile_count())
  }
  if (i >= WARMUP) {
    const km = i * 0.05
    const wm = mb(workerCore)
    const mm = mb(mainCore)
    const mvm = mb(moverCore)
    wSamples.push({ km, mb: wm })
    mSamples.push({ km, mb: mm })
    mvSamples.push({ km, mb: mvm })
    totalSamples.push({ km, mb: wm + mm + mvm })
    editCounts[0].push(mainCore.core_mem_stat(16))
    editCounts[1].push(moverCore.core_mem_stat(16))
  }
}

console.log(`  workload: ${rockets} launches, ${rocketBursts} rocket impacts, ${strikes} strikes above 40 cells/s, ${swaps} swaps, ${solverEdits} solver edit records`)
for (const [i, counts] of editCounts.entries()) {
  console.log(`  ${i === 0 ? 'page' : 'mover'} w_edits: ${counts[0]} -> ${counts.at(-1)} (peak ${Math.max(...counts)})`)
}
for (const [i, counts] of editCounts.entries()) {
  const name = i === 0 ? 'page' : 'mover'
  check(Math.max(...counts) <= 256, `${name} retained edit count <= 256 along the route`)
}
check(rockets >= 40 && rocketBursts >= 40 && strikes >= 100 && swaps >= 10 && solverEdits >= 500, 'destructive workload reached its edit, rocket, strike and swap floors')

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
  `  TOTAL : ${totalStart.toFixed(2)} -> ${totalEnd.toFixed(2)} MB (slope ${totalSlope.toFixed(3)} MB/km over 4.5 km after warmup)`,
)

check(wSlope <= 1.0, `worker steady-state slope <= 1.0 MB/km (got ${wSlope.toFixed(3)} MB/km)`)
check(wEnd <= 32.0, `worker end linear memory <= 32.0 MB with fine_cells(1) + edits (got ${wEnd.toFixed(2)} MB)`)
check(mSlope <= 1.0, `main steady-state slope <= 1.0 MB/km (got ${mSlope.toFixed(3)} MB/km)`)
check(mEnd <= 60.0, `main end linear memory <= 60.0 MB after car meshing and edited nav upkeep (got ${mEnd.toFixed(2)} MB)`)
check(navDone > 0, `main nav_upkeep finished tiles over the drive (${navDone})`)
check(mainCore.nav_tile_count() <= 128, `main phone nav tile count <= 128 (got ${mainCore.nav_tile_count()})`)
// Cooked city tiles add the dense street and building collision workload. The combined ceiling stays the same.
const moverLimit = sfRelease ? 1.25 : 1.0
check(mvSlope <= moverLimit, `mover steady-state slope <= ${moverLimit.toFixed(2)} MB/km (got ${mvSlope.toFixed(3)} MB/km)`)
check(
  totalSlope <= 2.0,
  `combined destructive Wasm steady-state slope <= 2.0 MB/km (got ${totalSlope.toFixed(3)} MB/km)`,
)

console.log(`\nwasm-core-memory-soak: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
