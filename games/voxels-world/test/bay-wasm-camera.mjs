// Regression checks for #398 (Bay evicted slow-tile resting lock, setTaken callback,
// wasm >>> 0 linear-memory view helper) and #397 (vertical probe camera basis).
// Pure Node check (no GPU / Playwright).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as bay from '../../../engine/page/bay.ts'
import { streetGround } from '../places/sf/main/play-features.ts'
import { useFineCore, wasmFaces } from '../../../engine/page/fine-core.ts'
import { camera, viewProjection } from '../../../engine/probe/gpu.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 1. Bay evicted slow-tile resting lock (#398 box 3) & setTaken (#398 box 4) ─────────────
console.log('1. Bay evicted slow-tile resting lock & setTaken')

const packBytes = (() => {
  const head = Int32Array.from([0x3159_4142, 0, 0, 2500, 2500, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const g = Int16Array.from([100, 100, 100, 100])
  const out = new Uint8Array(head.byteLength + g.byteLength)
  out.set(new Uint8Array(head.buffer), 0)
  out.set(new Uint8Array(g.buffer), head.byteLength)
  return out
})()
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const packSha = sha(packBytes)
const placementTiles = {}
for (const boundary of [10, 20, 30, 40]) {
  for (const tz of [0, 1]) for (const tx of [boundary - 1, boundary]) {
    const key = `${tx}_${tz}`
    placementTiles[key] = { path: `tiles/0/${key}.bay`, bytes: packBytes.byteLength, sha256: packSha }
  }
}
const manifestObj = {
  version: 1,
  frame: '10n4250',
  levels: [
    {
      level: 0,
      size: 2500,
      gstep: 10,
      tiles: {
        '0_0': { path: 'tiles/0/0_0.bay', bytes: packBytes.byteLength, sha256: packSha },
        '1_0': { path: 'tiles/0/1_0.bay', bytes: packBytes.byteLength, sha256: packSha },
        ...placementTiles,
      },
      sea: [],
    },
    { level: 1, size: 10000, gstep: 20, tiles: {}, sea: [] },
    { level: 2, size: 40000, gstep: 160, tiles: {}, sea: [] },
  ],
  names: {},
  credits: ['test'],
}
const manifestBuf = Buffer.from(JSON.stringify(manifestObj))
const releaseSha = sha(manifestBuf)
const pointerBuf = Buffer.from(JSON.stringify({ version: 1, release: releaseSha, manifest: 'manifest.json' }))

let release00 = null
let release10 = null
let req00 = 0
let req10 = 0
let releaseFollow

const mockRead = async (url) => {
  const path = new URL(String(url)).pathname
  if (path.endsWith('/current.json')) return new Response(pointerBuf, { status: 200 })
  if (path.endsWith('/manifest.json')) return new Response(manifestBuf, { status: 200 })
  if (path.endsWith('/tiles/0/0_0.bay')) {
    req00++
    if (req00 === 1) return new Promise((resolve) => { release00 = resolve })
    return new Response(packBytes, { status: 200 })
  }
  if (path.endsWith('/tiles/0/1_0.bay')) {
    req10++
    if (req10 === 1) return new Promise((resolve) => { release10 = resolve })
    return new Response(packBytes, { status: 200 })
  }
  if (/\/tiles\/0\/(29|39)_0\.bay$/.test(path)) return new Promise((r) => { releaseFollow = r })
  if (placementTiles[path.split('/').at(-1)?.replace('.bay', '')]) return new Response(packBytes)
  return new Response('', { status: 404 })
}

const dropLog = []
const fakeCore = {
  memory: new WebAssembly.Memory({ initial: 2 }),
  bay_room: () => 0,
  bay_load: () => 1,
  bay_load_staged: () => 1,
  bay_marks: () => 0,
  bay_kerbs: () => 0,
  bay_bridges: () => 0,
  bay_begin: () => {},
  bay_drop: (x0, z0, gstep) => { dropLog.push({ x0, z0, gstep }); return 1 },
  bay_hero: () => 1,
  bay_landmarks: () => {},
}

await bay.hold({ pointer: 'https://test.local/current.json', read: mockRead, heroes: [], squares: null })

const takenCalls = []
bay.setTaken((c, x0, z0, size) => takenCalls.push({ c, x0, z0, size }))

// 1a. Slow tile exceeds `within` -> returns 'slow' and sets resting=Infinity while resident.
const slow1 = await bay.ground(fakeCore, 100, 100, 200, 200, 1, 30)
check(slow1 === 'slow', `initial slow tile exceeds within -> 'slow' (got ${String(slow1)})`)

// While still resident and not ready, a second ask must still report 'slow'.
const slow2 = await bay.ground(fakeCore, 100, 100, 200, 200, 1, 30)
check(slow2 === 'slow', `resident slow tile still reports 'slow' (got ${String(slow2)})`)

// Evict before the slow fetch lands.
await pause(5)
const evicted00 = bay.forget(fakeCore, 0)
check(evicted00 === 1, `forget(core, 0) evicted slow tile 0/0_0 (count=${evicted00})`)

// Late resolution of the evicted fetch.
assert.ok(release00, '0/0_0 fetch should be in flight')
release00(new Response(packBytes, { status: 200 }))
await pause(20)

// Subsequent ask must succeed (null, NOT 'resting') and invoke setTaken.
const retry00 = await bay.ground(fakeCore, 100, 100, 200, 200, 1, 500)
check(retry00 === null, `subsequent ground() after evicted slow tile resolves succeeds (expected null, got ${String(retry00)})`)
check(bay.holds(fakeCore, 100, 100, 200, 200, 1), 'core holds 0/0_0 after retry')
check(
  takenCalls.some((t) => t.c === fakeCore && t.x0 === 0 && t.z0 === 0 && t.size === 2500),
  `setTaken invoked for 0/0_0 (calls=${JSON.stringify(takenCalls.map(({ x0, z0, size }) => ({ x0, z0, size })))})`,
)

// 1b. Slow tile evicted and immediately re-requested BEFORE the in-flight fetch resolves.
const slow10 = await bay.ground(fakeCore, 2600, 100, 2700, 200, 1, 30)
check(slow10 === 'slow', `slow tile 0/1_0 exceeds within -> 'slow' (got ${String(slow10)})`)
await pause(5)
const evicted10 = bay.forget(fakeCore, 0)
check(evicted10 >= 1 && !bay.holds(fakeCore, 2600, 100, 2700, 200, 1), `forget(core, 0) evicted slow tile 0/1_0 (count=${evicted10})`)

dropLog.length = 0
const inFlightRetryP = bay.ground(fakeCore, 2600, 100, 2700, 200, 1, 500)
await pause(5)
assert.ok(release10, '0/1_0 fetch should be in flight')
release10(new Response(packBytes, { status: 200 }))
const inFlightRetry = await inFlightRetryP
await pause(10)
check(inFlightRetry === null, `re-requesting evicted slow tile before late resolve succeeds (expected null, got ${String(inFlightRetry)})`)
check(dropLog.filter((d) => d.x0 === 2500 && d.z0 === 0).length === 0, `late resolve of evicted 0/1_0 does not drop replacement pack (drops=${dropLog.length})`)
check(
  takenCalls.some((t) => t.c === fakeCore && t.x0 === 2500 && t.z0 === 0 && t.size === 2500),
  'setTaken invoked for 0/1_0',
)

// Phone join: four fine tiles per destination and a concurrent, stalled camera load.
{
  const core = { ...fakeCore, memory: new WebAssembly.Memory({ initial: 2 }) }
  bay.HOLD.pageKeep[0] = 4
  const z = 2500, followX = 75_000, host = { x: 25_000, z }, own = { x: 50_000, z }
  const radius = 400
  const heldAt = ({ x, z }) => bay.holds(core, x - radius, z - radius, x + radius + 1, z + radius + 1, 1)
  const follow = bay.need(core, followX - radius, z - radius, followX + radius, z + radius, 1)
  while (!releaseFollow) await pause(1)
  const read = await bay.withGroundAt(core, [host, own], radius, 500, ([hostReady, ownReady]) =>
    hostReady && ownReady && heldAt(host) && heldAt(own))
  check(read, 'join reads both distant four-tile destinations while follow is stalled')
  check(heldAt(host) && heldAt(own), 'placement cleanup preserves both newly loaded destinations for immediate queries')
  releaseFollow(new Response(packBytes))
  check(await follow, 'follow finishes after the placement read')
  await pause(5)
  bay.forget(core, 0)
  check(bay.holding(core).every((n) => n === 0), 'placement releases all tile pins')

  releaseFollow = undefined
  const stalled = { x: 100_000, z }
  const missing = await bay.withGroundAt(core, [host, stalled], radius, 200, ([hostReady, otherReady]) => hostReady && !otherReady && heldAt(host))
  check(missing, 'timed-out place is excluded and the ready place stays pinned through the read')
  await pause(5)
  bay.forget(core, 0)
  const finishLate = releaseFollow
  finishLate?.(new Response(packBytes))
  check(bay.holding(core).every((n) => n === 0), 'timed-out placement releases its pins')
}

// The car has passed the trap. Streaming can reclaim the start while the
// worker is preparing a retry, even when it was ready on the button press.
for (const outcome of ['settled', 'failed', 'swapped']) {
  const core = { ...fakeCore, memory: new WebAssembly.Memory({ initial: 2 }) }
  let owner = core, released = 0
  const start = streetGround({
    getInner: () => owner,
    async prepareLanding() {
      await pause(5)
      bay.forget(core, 0)
      check(start.ready(2500, 250), 'retry keeps the page road through worker preparation')
      if (outcome === 'failed') return null
      if (outcome === 'swapped') owner = {}
      return () => { released++ }
    },
  })
  // A start on a tile corner needs all four packs.
  await bay.ground(core, 24710, 2210, 25290, 2790, 1)
  assert.ok(start.ready(2500, 250))
  const release = await start.warm(2500, 250)
  assert.equal(!!release, outcome === 'settled')
  await pause(5)
  bay.forget(core, 0)
  if (release) {
    check(start.ready(2500, 250) && !released, 'both roads stay loaded until the car settles')
    release()
    await pause(5)
    bay.forget(core, 0)
  }
  check(bay.holding(core)[0] === 0 && released === (outcome === 'failed' ? 0 : 1), 'retry releases both holds when ' + outcome)
}

// ── 2. Wasm >>> 0 pointer & view helper (#398 box 9) ───────────────────────────────────────
console.log('2. Wasm >>> 0 pointer & view helper')

let wasmMod = null
try {
  wasmMod = await import('../../../engine/page/wasm.ts')
} catch (err) {
  check(false, `import ../../../engine/page/wasm.ts failed: ${err.code || err.message}`)
}

if (wasmMod) {
  const { wasmPtr, wasmView } = wasmMod

  const ptrCases = [
    [0, 0],
    [1024, 1024],
    [-1024, 4294966272],
    [0x80000000 | 0, 0x80000000],
    [0x80000100 | 0, 0x80000100],
    [-1, 0xffffffff],
  ]
  for (const [signed, unsigned] of ptrCases) {
    check(wasmPtr(signed) === unsigned, `wasmPtr(${signed}) === ${unsigned} (got ${wasmPtr(signed)})`)
  }

  const mem = new WebAssembly.Memory({ initial: 1 })
  // Verify wasmView passes unsigned (ptr >>> 0) byteOffset to Ctor even for negative signed i32 pointers.
  class RecordingView {
    constructor(buffer, byteOffset, length) {
      this.buffer = buffer
      this.byteOffset = byteOffset
      this.length = length
      this.byteLength = length
    }
  }
  for (const [signed, unsigned] of [[-1024, 4294966272], [0x80000000 | 0, 0x80000000], [0x80000100 | 0, 0x80000100]]) {
    const v = wasmView(RecordingView, mem, signed, 16)
    check(v.buffer === mem.buffer && v.byteOffset === unsigned && v.length === 16, `wasmView passes unsigned byteOffset ${unsigned} for signed i32 ${signed}`)
  }

  // Real typed-array round-trip + memory.grow() evaluation-order safety.
  const u32 = wasmView(Uint32Array, mem, 64, 4)
  u32.set([11, 22, 33, 44])
  check(
    Array.from(wasmView(Uint32Array, mem, 64, 4)).join(',') === '11,22,33,44',
    'wasmView round-trips real Uint32Array in WebAssembly.Memory',
  )

  const oldBuf = mem.buffer
  const growAndReturnPtr = () => {
    mem.grow(1)
    return 65536
  }
  const grownView = wasmView(Uint32Array, mem, growAndReturnPtr(), 4)
  grownView.set([7, 8, 9, 10])
  check(
    grownView.buffer === mem.buffer && grownView.buffer !== oldBuf && grownView[3] === 10,
    'wasmView evaluates ptr before reading memory.buffer across memory.grow()',
  )

  // Functional check on fine-core.ts: export that grows memory inside fine_faces_ptr() must not hit detached buffer.
  const fcMem = new WebAssembly.Memory({ initial: 1 })
  let fcPtr = 0
  const fakeFineCore = {
    memory: fcMem,
    fine_cells_room: () => { fcPtr = 128; return fcPtr },
    fine_cells_ptr: () => fcPtr,
    fine_out_cells_ptr: () => 256,
    fine_bytes_room: () => 512,
    fine_bytes_ptr: () => 512,
    fine_bytes_len: () => 0,
    fine_palette_room: () => 1024,
    fine_palette_ptr: () => 1024,
    fine_palette_len: () => 0,
    fine_params_room: () => 2048,
    fine_faces_ptr: () => {
      fcMem.grow(1)
      new Uint32Array(fcMem.buffer, 65536, 2).set([0x12345678, 0x9abcdef0])
      return 65536
    },
    fine_smooth_ptr: () => 65536,
    fine_filled: () => 1,
    fine_swap_out_to_cells: () => {},
    fine_unrun_b64: () => 1,
    fine_encode_runs: () => 0,
    fine_faces: () => 1,
    fine_faces_smooth: () => 1,
    fine_coarser: () => 1,
    fine_sculpt_coupe: () => 1,
    fine_sculpt_kart: () => 1,
    fine_sculpt_ojai: () => 1,
  }
  useFineCore(fakeFineCore)
  let fineOk = false
  try {
    const faces = wasmFaces(new Uint16Array([1]), [1, 1, 1])
    fineOk = !!faces && faces.length === 2 && faces[0] === 0x12345678 && faces[1] === 0x9abcdef0
  } catch (e) {
    fineOk = false
    console.log(`    wasmFaces threw: ${e.message}`)
  }
  check(fineOk, 'fine-core.ts wasmFaces survives memory.grow() inside fine_faces_ptr() via wasmView')
}

// Source audit: bay.ts and fine-core.ts must route all wasm memory typed-array views through wasmView.
const rawMemViewRe = /new\s+(?:Uint8|Uint16|Uint32|Int8|Int16|Int32|Float32|Float64|BigInt64|BigUint64)Array\s*\([^)]*memory\.buffer/g
for (const rel of ['../../../engine/page/bay/prepare.ts', '../../../engine/page/bay/ingest.ts', '../../../engine/page/fine-core.ts']) {
  const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
  const rawMatches = src.match(rawMemViewRe) ?? []
  check(rawMatches.length === 0, `${rel} has 0 raw memory.buffer TypedArray views (found ${rawMatches.length})`)
  check(/from ['"]\.\.?\/wasm\.ts['"]/.test(src) && src.includes('wasmView('), `${rel} uses wasmView from wasm.ts`)
}

// ── 3. Probe camera vertical look-up / look-down (#397 Ask E -> H) ─────────────────────────
console.log('3. Probe camera vertical look-up / look-down')

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const len3 = (a) => Math.hypot(a[0], a[1], a[2])
const project = (vp, p) => {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12]
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13]
  const z = vp[2] * p[0] + vp[6] * p[1] + vp[10] * p[2] + vp[14]
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15]
  return [x / w, y / w, z / w, w]
}

const camCases = [
  ['straight up', [0, 0, 0], [0, 10, 0]],
  ['straight down', [0, 10, 0], [0, 0, 0]],
  ['near-vertical up', [0, 0, 0], [1e-5, 10, 0]],
  ['oblique', [3, 4, 5], [0, 1, -2]],
]

for (const [label, eye, target] of camCases) {
  const cam = camera(eye, target, 60)
  const lF = len3(cam.forward), lR = len3(cam.right), lU = len3(cam.up)
  check(
    Math.abs(lF - 1) < 1e-6 && Math.abs(lR - 1) < 1e-6 && Math.abs(lU - 1) < 1e-6,
    `${label}: unit basis lengths (|f|=${lF.toFixed(4)}, |r|=${lR.toFixed(4)}, |u|=${lU.toFixed(4)})`,
  )
  const dFR = Math.abs(dot3(cam.forward, cam.right))
  const dFU = Math.abs(dot3(cam.forward, cam.up))
  const dRU = Math.abs(dot3(cam.right, cam.up))
  check(
    dFR < 1e-6 && dFU < 1e-6 && dRU < 1e-6,
    `${label}: pairwise orthogonal (|f·r|=${dFR.toExponential(1)}, |f·u|=${dFU.toExponential(1)}, |r·u|=${dRU.toExponential(1)})`,
  )
  const back = [-cam.forward[0], -cam.forward[1], -cam.forward[2]]
  const handed = dot3(cross3(cam.right, cam.up), back)
  check(
    Math.abs(handed - 1) < 1e-6,
    `${label}: right-handed basis det(r,u,-f)=+1 (got ${handed.toFixed(4)})`,
  )

  const vp = viewProjection(cam, 16 / 9, 0.1, 1000)
  check(Array.from(vp).every(Number.isFinite), `${label}: viewProjection entries are finite`)

  const pCenter = [eye[0] + cam.forward[0] * 5, eye[1] + cam.forward[1] * 5, eye[2] + cam.forward[2] * 5]
  const pRight = [pCenter[0] + cam.right[0] * 2, pCenter[1] + cam.right[1] * 2, pCenter[2] + cam.right[2] * 2]
  const pUp = [pCenter[0] + cam.up[0] * 2, pCenter[1] + cam.up[1] * 2, pCenter[2] + cam.up[2] * 2]
  const ndcC = project(vp, pCenter)
  const ndcR = project(vp, pRight)
  const ndcU = project(vp, pUp)
  const distinct = Math.hypot(ndcR[0] - ndcC[0], ndcR[1] - ndcC[1]) > 0.2
    && Math.hypot(ndcU[0] - ndcC[0], ndcU[1] - ndcC[1]) > 0.2
    && Math.hypot(ndcR[0] - ndcU[0], ndcR[1] - ndcU[1]) > 0.2
  check(
    distinct && ndcC[2] > 0 && ndcC[2] < 1,
    `${label}: non-degenerate viewProjection (center=[${ndcC[0].toFixed(2)},${ndcC[1].toFixed(2)}], right=[${ndcR[0].toFixed(2)},${ndcR[1].toFixed(2)}], up=[${ndcU[0].toFixed(2)},${ndcU[1].toFixed(2)}])`,
  )
}

// Explicit world-space off-axis projection test for vertical cameras (does not depend on cam.right/cam.up).
for (const [label, eye, target] of [['straight up', [0, 0, 0], [0, 10, 0]], ['straight down', [0, 10, 0], [0, 0, 0]]]) {
  const vp = viewProjection(camera(eye, target, 60), 1, 0.1, 1000)
  const a = project(vp, [2, 5, 0])
  const b = project(vp, [0, 5, -2])
  const sep = Math.hypot(a[0] - b[0], a[1] - b[1])
  check(sep > 0.5, `${label}: distinct world points [2,5,0] and [0,5,-2] separate in NDC (sep=${sep.toFixed(3)})`)
}

if (failures.length) {
  console.error(`FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('all bay-wasm-camera checks ok')
