/**
 * Regression checks for Bay Bridge Intro stall loop & `laps.steer` spikes (#1595):
 * 1. Phone `World` worker recycle respects post-init `baseWasmBytes` (streamed landmarks/kerbs/bridges)
 *    so healthy SF workers never enter an infinite zero-cooldown respawn spiral, while still recycling
 *    when dynamic Wasm growth exceeds `baseWasmBytes + headroom`, and caps consecutive zero-cooldown
 *    hard-over recycles even when `baseWasmBytes` is absent.
 * 2. `LNDB` largest-first pack streaming in `bay.ts` ingests multi-pack bundles with significantly lower
 *    Wasm linear memory peak than staging the entire bundle at once.
 * 3. Browser `localSpeech()` defers `speechSynthesis` XPC (`getVoices` / `cancel` / `speak`) off the rAF
 *    `lap('steer')` critical path, caches filtered English local voices across lines, and cancels stale
 *    queued lines on `stop()`.
 * 4. `seesCar()` uses single-call `los` (`core.world_los`) when provided instead of per-step `solid()` loops.
 * 5. `MapGpu.warm()` compiles its 5 MSAA pipelines sequentially (max concurrency 1) on WebKit browsers.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setBudgetTier, streamLandmarksInto } from '../../../engine/page/bay.ts'
import { seesCar } from '../places/sf/intro/act-zero.ts'
import { localSpeech } from '../places/sf/intro/radio.ts'
import { MapGpu } from '../../../engine/page/map-gpu.ts'
import { World } from '../../../engine/page/world.ts'

const MB = 1024 * 1024
let passed = 0
function check(cond, msg) {
  assert.ok(cond, msg)
  passed++
  console.log(`  ok - ${msg}`)
}

const origGPUBuf = globalThis.GPUBufferUsage
const origGPUStage = globalThis.GPUShaderStage
globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40, VERTEX: 0x20, INDEX: 0x10 }
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

// ── 1. Phone World worker recycle respects baseWasmBytes & prevents zero-cooldown thrash ──
console.log('\n1. Phone World worker recycle baseline & thrash guard')
{
  const prevWorker = globalThis.Worker
  const spawned = []
  globalThis.Worker = class SpyWorker {
    constructor(url) {
      this.url = String(url)
      this.onmessage = null
      this.onerror = null
      this.sent = []
      this.terminated = false
      spawned.push(this)
    }
    postMessage(msg) {
      if (msg?.tiles) { msg.tiles.close?.(); return }
      this.sent.push(msg)
    }
    terminate() { this.terminated = true }
  }
  const device = {
    createBuffer(desc) { return { label: desc.label } },
    queue: { writeBuffer() {} },
  }
  setBudgetTier('phone')
  try {
    // 1a. Healthy SF phone worker: boots at baseWasmBytes=40 MiB (streamed landmarks+kerbs+bridges)
    // and settles at 53 MiB working set -> MUST NOT recycle across 20 column builds!
    const sfWorld = new World(device, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 65_536,
      workers: 1,
      askOnAnswer: true,
    })
    sfWorld.update([0, 0, 0])
    const w0 = spawned[0]
    for (let i = 0; i < 20; i++) {
      if (!w0.sent.length) sfWorld.update([i * 128, 0, 0])
      const m = w0.sent.shift()
      assert.ok(m, `worker received ask ${i}`)
      w0.onmessage({
        data: {
          id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
          sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
          ms: 2, refused: 0, wasmBytes: 53 * MB, baseWasmBytes: 40 * MB,
        },
      })
    }
    check(w0.terminated === false && spawned.length === 1,
      `healthy 53 MiB SF phone worker (40 MiB baseline) performs 0 recycles across 20 columns (spawned=${spawned.length})`)

    // 1b. Genuine dynamic growth past baseWasmBytes + 24 MiB (66 MiB > 64 MiB) MUST still recycle cleanly!
    if (!w0.sent.length) sfWorld.update([2000, 0, 0])
    assert.ok(w0.sent.length > 0, 'worker has asks queued for leak test')
    while (w0.sent.length) {
      const m = w0.sent.shift()
      w0.onmessage({
        data: {
          id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
          sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
          ms: 2, refused: 0, wasmBytes: 66 * MB, baseWasmBytes: 40 * MB,
        },
      })
    }
    check(w0.terminated === true && spawned.length === 2 && sfWorld.stats.crashed === 0,
      `leaking SF phone worker (66 MiB > 40 + 24 MiB) still recycles cleanly (spawned=${spawned.length}, crashed=${sfWorld.stats.crashed})`)
    sfWorld.close?.()

    // A maker of a generated city begins with its buildings (42 MiB) and stands near 80 with those of one view found and
    // built: with the room of any other city it was replaced every half second of a first visit (#2844).
    const { maybeRecycleOp } = await import('../../../engine/page/world-ingest.ts')
    const replaced = (wasm, headroom) => {
      let times = 0
      const slot = { baseWasmBytes: 42 * MB, wasmBytes: wasm * MB, busy: 0, pillarIds: new Set(), retiring: false, consecutiveHardRecycles: 0, softDeferStartAt: NaN }
      maybeRecycleOp({ maxWorkerWasmBytes: 24 * MB, workerGrowthHeadroomBytes: headroom * MB, workers: [slot], isDrivingFast: false, asks: [], recycleCooldownMs: 0, lastRecycleAt: -Infinity, recycle: () => times++ }, slot)
      return times
    }
    check(replaced(79, 24) === 1 && replaced(79, 40) === 0 && replaced(95, 40) === 1, 'the room a maker has to grow is what the city asks for, and it still ends')

    // 1c. Even without baseWasmBytes in a 2-worker pool where a healthy sibling keeps answering under cap,
    // consecutive zero-cooldown hardOver recycles on the over-cap slot cap at 2 and then honor recycleCooldownMs!
    const beforeCap = spawned.length
    const capWorld = new World(device, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 65_536,
      workers: 2,
      askOnAnswer: true,
      maxWorkerWasmBytes: 24 * MB,
      recycleCooldownMs: 60_000,
    })
    const healthy = spawned[beforeCap]
    let leaky = spawned[beforeCap + 1]
    for (let cycle = 0; cycle < 5; cycle++) {
      capWorld.update([cycle * 256, 0, 0])
      // Interleave healthy sibling replies under cap so a shared counter would have been falsely reset.
      while (healthy.sent.length) {
        const m = healthy.sent.shift()
        healthy.onmessage({
          data: {
            id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
            sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
            ms: 1, refused: 0, wasmBytes: 16 * MB,
          },
        })
      }
      while (leaky.sent.length) {
        const m = leaky.sent.shift()
        leaky.onmessage({
          data: {
            id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
            sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
            // Over by more than 15% but under 35%: above that it is an emergency, which no count holds back.
            ms: 1, refused: 0, wasmBytes: 30 * MB,
          },
        })
      }
      if (leaky.terminated) leaky = spawned.at(-1)
    }
    const capSpawns = spawned.length - beforeCap
    check(capSpawns === 4 && healthy.terminated === false,
      `per-slot hardOver caps at 2 immediate recycles even with healthy sibling traffic (totalSpawns=${capSpawns})`)
  } finally {
    for (const w of spawned) w.terminate()
    globalThis.Worker = prevWorker
  }
}

// ── 2. LNDB largest-first streaming keeps Wasm memory well below whole-bundle staging ──
console.log('\n2. LNDB largest-first streaming Wasm peak check')
{
  const wasmBytes = readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url))
  const makeLnd1Pack = (id, brickCount) => {
    // Minimal valid LND1 pack with 1 volume of `brickCount` uniform bricks (24 B each).
    const headerBytes = 8 * 4 + 24 + 48 // 8 u32s + reach(6f32) + night(12f32)
    const volBytes = 3 * 4 + brickCount * 24 // wire_step, brick_n, pool_n + bricks
    const buf = new ArrayBuffer(headerBytes + volBytes)
    const dv = new DataView(buf)
    let o = 0
    dv.setUint32(o, 0x31444e4c, true); o += 4 // 'LND1'
    dv.setUint32(o, 1, true); o += 4 // version
    dv.setUint32(o, id, true); o += 4
    dv.setUint32(o, 0, true); o += 4 // flags
    dv.setUint32(o, 1, true); o += 4 // vol_n = 1
    dv.setUint32(o, 0, true); o += 4 // deck_n = 0
    dv.setUint32(o, 0, true); o += 4 // sections = 0
    dv.setUint32(o, 0, true); o += 4 // reserved
    o += 24 + 48 // reach + night
    dv.setUint32(o, 4, true); o += 4 // wire_step = 4 dm
    dv.setUint32(o, brickCount, true); o += 4
    dv.setUint32(o, 0, true); o += 4 // pool len = 0
    for (let i = 0; i < brickCount; i++) {
      // Sorted packed brick key: (bx + 2^19) | ((bz + 2^19) << 20) | ((by + 2^19) << 40)
      const key = BigInt(i + (1 << 19)) | (BigInt(1 << 19) << 20n) | (BigInt(1 << 19) << 40n)
      dv.setBigUint64(o, key, true); o += 8
      dv.setUint32(o, 1, true); o += 4 // occ_lo
      dv.setUint32(o, 0, true); o += 4 // occ_hi
      dv.setUint32(o, 0, true); o += 4 // attr_ref (uniform)
      dv.setUint32(o, 1, true); o += 4 // mip_kind
    }
    return new Uint8Array(buf)
  }
  const packs = [
    makeLnd1Pack(1, 30_000),  // ~0.6 MB
    makeLnd1Pack(2, 120_000), // ~2.4 MB
    makeLnd1Pack(3, 180_000), // ~3.6 MB
    makeLnd1Pack(4, 220_000), // ~4.4 MB
  ]
  const totalLen = 16 + packs.reduce((s, p) => s + 4 + p.byteLength, 0)
  const bundle = new Uint8Array(totalLen)
  const bdv = new DataView(bundle.buffer)
  bdv.setUint32(0, 0x42444e4c, true) // 'LNDB'
  bdv.setUint32(4, 1, true)
  bdv.setUint32(8, packs.length, true)
  bdv.setUint32(12, 0, true)
  let cur = 16
  for (const p of packs) {
    bdv.setUint32(cur, p.byteLength, true); cur += 4
    bundle.set(p, cur); cur += p.byteLength
  }

  // Whole-bundle load (old behavior)
  const { instance: oldInst } = await WebAssembly.instantiate(wasmBytes, {})
  const oldCore = oldInst.exports
  const oldPtr = oldCore.bay_room(bundle.byteLength)
  new Uint8Array(oldCore.memory.buffer, oldPtr, bundle.byteLength).set(bundle)
  assert.equal(oldCore.world_landmark_load(), 4)
  const oldMem = oldCore.memory.buffer.byteLength

  // Largest-first pack-by-pack load via the real exported `streamLandmarksInto` in bay.ts
  const { instance: newInst } = await WebAssembly.instantiate(wasmBytes, {})
  const newCore = newInst.exports
  streamLandmarksInto(newCore, bundle.buffer)
  const newMem = newCore.memory.buffer.byteLength
  check(newCore.world_landmark_count() === 4 && newMem < oldMem,
    `bay.ts streamLandmarksInto() lowers Wasm peak (${(newMem / MB).toFixed(2)} MiB < ${(oldMem / MB).toFixed(2)} MiB) with all 4 packs loaded`)

  // Malformed LNDB header (truncated length) falls back cleanly to core rejection without throwing.
  const bad = bundle.slice(0, bundle.byteLength - 8)
  const prevWarn = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    const { instance: badInst } = await WebAssembly.instantiate(wasmBytes, {})
    const badCore = badInst.exports
    streamLandmarksInto(badCore, bad.buffer)
    check(badCore.world_landmark_count() === 0 && warns.length === 1,
      `streamLandmarksInto() falls back cleanly on malformed LNDB bundle (count=${badCore.world_landmark_count()}, warns=${warns.length})`)
  } finally {
    console.warn = prevWarn
  }
}

// ── 3. Browser localSpeech defers speechSynthesis XPC off rAF & caches getVoices() ──
console.log('\n3. Browser localSpeech off-rAF deferral & voice caching')
{
  let getVoicesCalls = 0, speakCalls = 0, cancelCalls = 0
  const spoken = []
  const listeners = new Map()
  const fakeSynth = {
    speaking: false,
    getVoices() {
      getVoicesCalls++
      return [
        { localService: false, lang: 'en-US', name: 'Cloud' },
        { localService: true, lang: 'en-US', name: 'LocalA' },
        { localService: true, lang: 'en-GB', name: 'LocalB' },
      ]
    },
    speak(u) { speakCalls++; spoken.push(u) },
    cancel() { cancelCalls++ },
    addEventListener(ev, fn) { listeners.set(ev, fn) },
  }
  const saved = {
    requestAnimationFrame: globalThis.requestAnimationFrame,
    window: globalThis.window,
    document: globalThis.document,
    SpeechSynthesisUtterance: globalThis.SpeechSynthesisUtterance,
  }
  class FakeUtterance {
    constructor(text) { this.text = text }
  }
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16)
  globalThis.document = { hidden: false }
  globalThis.window = { speechSynthesis: fakeSynth }
  globalThis.SpeechSynthesisUtterance = FakeUtterance
  const sound = { running: true, getVolume: () => ({ master: 1, sfx: 1, music: 1, muted: false }), play() {} }
  try {
    const sp = localSpeech(() => 1) // the station's reports: the mission's own lines are clips (intro-sound.mjs)
    sp.say(sound, 'Dispatch', 'Line one.')
    // Synchronous rAF lap('steer') call MUST NOT touch speechSynthesis XPC!
    check(getVoicesCalls === 0 && speakCalls === 0 && cancelCalls === 0,
      `browser localSpeech.say() performs 0 synchronous speechSynthesis calls inside steer (getVoices=${getVoicesCalls}, speak=${speakCalls}, cancel=${cancelCalls})`)
    await new Promise((r) => setTimeout(r, 15))
    check(getVoicesCalls === 1 && speakCalls === 1 && spoken[0].text === 'Line one.',
      `deferred macrotask speaks line 1 and populates voice cache (getVoices=${getVoicesCalls}, speak=${speakCalls})`)

    // Second line reuses cached voices without calling getVoices() again!
    sp.say(sound, 'Mack', 'Line two.')
    await new Promise((r) => setTimeout(r, 15))
    check(getVoicesCalls === 1 && speakCalls === 2 && spoken[1].text === 'Line two.',
      `second line reuses cached voice list (getVoices=${getVoicesCalls}, speak=${speakCalls})`)

    // Calling stop() before macrotask fires cancels stale queued utterance without speaking it.
    sp.say(sound, 'Dispatch', 'Stale line.')
    sp.stop()
    await new Promise((r) => setTimeout(r, 15))
    check(speakCalls === 2, `stop() cancels pending queued utterance before synth.speak (speak=${speakCalls})`)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  }
}

// ── 4. seesCar single-call Wasm LOS fast path & real core.wasm world_los parity ──
console.log('\n4. seesCar single-call LOS fast path')
{
  let solidCalls = 0, losCalls = 0
  const solid = () => { solidCalls++; return false }
  const cop = { x: 0, y: 10, z: 0, heading: 0 }
  const seen = seesCar(cop, [600, 10, 0], solid, () => { losCalls++; return true })
  const blocked = seesCar(cop, [600, 10, 0], solid, () => { losCalls++; return false })
  // A clear view is one ray. A blocked one is two: at the bumper, then at the roof.
  check(seen === true && blocked === false && solidCalls === 0 && losCalls === 3,
    `seesCar with los callback skips per-step solid() loop (solidCalls=${solidCalls}, losCalls=${losCalls})`)
  // Both ways of looking, past a wall up to each height halfway along: a low one hides nothing, a tall one does.
  const wallTo = (top) => (x, y) => x >= 290 && x < 310 && y < top
  const past = (top) => [seesCar(cop, [600, 10, 0], wallTo(top)), seesCar(cop, [600, 10, 0], wallTo(top), (ax, ay, az, bx, by) => (ay + by) / 2 >= top)]
  const low = past(20), tall = past(40)
  check(low.every((v) => v === true) && tall.every((v) => v === false),
    `a curb or a low car between them does not hide the player, a wall does (low ${low}, tall ${tall})`)

  // Verify against real core.wasm `world_los` on clear sky and an edited concrete wall.
  const wasmBytes = readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  const los = (ax, ay, az, bx, by, bz) => core.world_los(ax, ay, az, bx, by, bz) !== 0
  const solidCore = (x, y, z) => { const k = core.world_kind(x, y, z) & 15; return k !== 0 && k !== 5 }
  const skyCop = { x: 100, y: 400, z: 100, heading: 0 }
  const skyTarget = [400, 400, 100]
  check(seesCar(skyCop, skyTarget, solidCore, los) === seesCar(skyCop, skyTarget, solidCore),
    'seesCar matches solidCore and core.world_los on clear line')
  // Stamp a solid concrete wall across x=[240..250], y=[390..420], z=[80..120] via world_edit (Boxes kind=0)
  const wall = Int32Array.of(0, 1, 240, 250, 390, 420, 80, 120, 12)
  const ptr = core.edits_room(wall.length)
  new Int32Array(core.memory.buffer, ptr, wall.length).set(wall)
  core.world_edit(-1)
  check(seesCar(skyCop, skyTarget, solidCore, los) === false && seesCar(skyCop, skyTarget, solidCore) === false,
    'seesCar blocks through an edited solid wall on both core.world_los and solidCore')
}

// ── 5. MapGpu.warm() compiles MSAA pipelines sequentially on WebKit ──
console.log('\n5. MapGpu.warm() sequential WebKit compilation')
{
  const savedRaf = globalThis.requestAnimationFrame
  const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0)
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
    configurable: true,
  })
  let inFlight = 0, maxInFlight = 0, compiled = 0
  const fakeDevice = {
    createBuffer: () => ({ destroy() {} }),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createBindGroup: () => ({}),
    createPipelineLayout: () => ({}),
    createShaderModule: () => ({}),
    createRenderPipelineAsync: async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      compiled++
      return {}
    },
  }
  try {
    const mapGpu = new MapGpu(fakeDevice, 'bgra8unorm', new Float32Array(256))
    await mapGpu.warm()
    check(compiled === 5 && maxInFlight === 1,
      `MapGpu.warm() compiles all 5 MSAA pipelines sequentially on WebKit (compiled=${compiled}, maxInFlight=${maxInFlight})`)
  } finally {
    if (savedRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = savedRaf
    if (savedNavDesc) Object.defineProperty(globalThis, 'navigator', savedNavDesc)
    else delete globalThis.navigator
  }
}

if (origGPUBuf === undefined) delete globalThis.GPUBufferUsage
else globalThis.GPUBufferUsage = origGPUBuf
if (origGPUStage === undefined) delete globalThis.GPUShaderStage
else globalThis.GPUShaderStage = origGPUStage

console.log(`\nbay-bridge-intro-stalls: ${passed} passed`)
