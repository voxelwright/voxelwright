// Regression tests for #129 (iPhone feedback s-mwyy70nl-xye8a):
// 1. The dynamic resolution governor (`createGovernor`) must not slash scale when CPU-bound or sawtooth-thrash on phones.
// 2. Camera `clearWay` deduplicates integer cell probes without missing thin 1-cell walls.
// 3. `trafficObstacleGap` breaks perpendicular mutual deadlocks while preventing overlaps.
// 4. `street()` rejects short road stubs whose endpoint enters a solid building and trims lanes whose width clips a wall.
import assert from 'node:assert/strict'
import { createGovernor, QUALITY_STEPS } from '../../engine/page/res-governor.ts'
import { clearWay } from '../../engine/page/eye.ts'
import { street, trafficObstacleGap, stepDeepensOverlap } from '../open-world/street/index.ts'
import { createRecorder } from '../../engine/page/recorder.ts'
import { boxes as boxEdit, rows as rowsEdit, stream as streamEdits } from '../../engine/page/edits.ts'
import { read as readTold } from '../../engine/page/told.ts'
import { writeCoreEdits, wasmView } from '../../engine/page/wasm.ts'
import { hearing } from '../../engine/page/sound/world.ts'
import { readFile } from 'node:fs/promises'
import { createWalkGraph } from '../../engine/sf-walks.mjs'

// ── 1. The dynamic resolution governor without a clock (phones): CPU-bound guard, on-time probing, GPU-bound backoff ──
// (res-governor.ts, #704, replaced steerScale; games/voxels-world/test/res-governor.mjs holds its traces.)
{
  const RANGE = { min: 0.4, max: 0.75, quality: 0.67 }
  const at = (scale) => { const g = createGovernor(RANGE); g.pin(scale); g.unpin(); return g }
  // Exact iPhone driving scenario: 20.5 ms frames driven by 16.5 ms of main-thread work (no clock).
  const s = at(0.45)
  let changes = 0
  for (let i = 0; i < 600; i++) if (s.frame({ budgetMs: 16.67, intervalMs: 20.5, workCpuMs: 16.5 })) changes++
  assert.equal(s.scale, 0.45, 'CPU-bound phone frames must not slash render scale')
  assert.equal(changes, 0, 'CPU-bound phone frames must trigger zero offscreen reallocations')

  // Marginal frames (17.8 ms: not late, not on time): the scale neither falls nor probes up.
  const sDead = at(0.5)
  let deadChanges = 0
  for (let i = 0; i < 600; i++) if (sDead.frame({ budgetMs: 16.67, intervalMs: 17.8, workCpuMs: 8.5 })) deadChanges++
  assert.equal(sDead.scale, 0.5, 'marginal phone frames keep a steady scale')
  assert.equal(deadChanges, 0, 'marginal frames cause no sawtooth')

  // Genuine GPU-bound phone frames (22 ms, 5.5 ms of work):
  // - Under Crisp Resolution First (#1598, default `shedFirst: true`), optional passes shed FIRST within a few frames
  //   before scale drops; once all active passes are shed, scale steps down at most once per `descendHold` (20 frames)
  //   to the floor, never rises while frames are late, and changes nothing more once at the floor.
  const sGpu = at(0.6)
  const drops = []
  let firstShed = -1
  let rises = 0
  let shedDropsAfterFloor = 0
  for (let i = 0; i < 900; i++) {
    const was = sGpu.scale, wasShed = sGpu.shed
    sGpu.frame({ budgetMs: 16.67, intervalMs: 22, workCpuMs: 5.5 })
    if (firstShed < 0 && sGpu.shed > 0) firstShed = i
    if (sGpu.scale < was) drops.push(i); else if (sGpu.scale > was) rises++
    if (was <= RANGE.min + 1e-6 && sGpu.shed < wasShed) shedDropsAfterFloor++
  }
  assert.ok(firstShed >= 0 && firstShed < 10, `GPU-bound phone must shed optional passes within a few frames (frame ${firstShed})`)
  assert.ok(drops.length > 0 && drops[0] > firstShed, `scale drops only after optional passes shed (firstShed=${firstShed}, firstDrop=${drops[0]})`)
  const closest = Math.min(...drops.slice(1).map((at, k) => at - drops[k]))
  assert.ok(drops.length < 2 || closest >= 20, `two phone backoffs are at least 20 frames apart (${closest})`)
  assert.ok(drops.length <= 4, `a phone comes down from 0.6 to its floor in a few reallocations (${drops.length})`)
  assert.equal(rises, 0, 'a phone whose frames are late never raises its scale')
  assert.equal(sGpu.scale, RANGE.min, 'GPU-bound phone frames end at the floor')
  assert.ok(drops.at(-1) < 600, `and it stays there: no scale change after frame ${drops.at(-1)}`)
  // At the floor every step is shed, however many the list has grown to (rcasOff, coarseDetail, gtaoOff came after this test).
  assert.equal(sGpu.shed, QUALITY_STEPS.length, `all ${QUALITY_STEPS.length} steps stay shed at the floor (got ${sGpu.shed})`)
  assert.equal(shedDropsAfterFloor, 0, 'no shed/restore oscillation once at the floor')

  // When no optional passes are active (`stepMask: 0`, e.g. `min` tier), scale drops directly within a few frames.
  const sNoSteps = createGovernor({ ...RANGE, stepMask: 0 })
  sNoSteps.pin(0.6); sNoSteps.unpin()
  const directDrops = []
  for (let i = 0; i < 900; i++) {
    const was = sNoSteps.scale
    sNoSteps.frame({ budgetMs: 16.67, intervalMs: 22, workCpuMs: 5.5 })
    if (sNoSteps.scale < was) directDrops.push(i)
  }
  assert.ok(directDrops.length > 0 && directDrops[0] < 10, `GPU-bound phone with no active steps backs off scale within a few frames (frame ${directDrops[0]})`)
  assert.equal(sNoSteps.scale, RANGE.min, 'no-step GPU-bound phone frames end at the floor')
  assert.ok(directDrops.at(-1) < 300, `and it stays there: no change after frame ${directDrops.at(-1)}`)

  // Comfortably fast frames: steps back up after the probe's dwell.
  const sUp = at(0.5)
  for (let i = 0; i < 400; i++) sUp.frame({ budgetMs: 16.67, intervalMs: 16.7, workCpuMs: 7 })
  assert.ok(sUp.scale > 0.5, `fast phone frames step scale back up (got ${sUp.scale})`)

  // (How a machine with a GPU clock comes down is res-governor.mjs's to hold: since #994 a partial clock is not
  // steered on at all, and two readings no longer drop the scale by themselves.)

  // #155 iPhone swapchain wait: the frame's CPU time is 29 ms because getCurrentTexture() blocks on Metal, but the
  // main thread's own work is 7.3 ms. The governor reads the work, so it backs off (shedding passes first, or dropping
  // scale immediately when `stepMask === 0`) instead of locking at its max.
  const sSwap = at(0.75)
  for (let i = 0; i < 10; i++) sSwap.frame({ budgetMs: 16.67, intervalMs: 35, workCpuMs: 7.3 })
  assert.ok(sSwap.shed > 0 || sSwap.scale < 0.75, `governor must back off on GPU-bound phone frames despite swapchain wait (shed=${sSwap.shed}, scale=${sSwap.scale})`)
  const sSwapNoSteps = createGovernor({ ...RANGE, stepMask: 0 })
  sSwapNoSteps.pin(0.75); sSwapNoSteps.unpin()
  for (let i = 0; i < 10; i++) sSwapNoSteps.frame({ budgetMs: 16.67, intervalMs: 35, workCpuMs: 7.3 })
  assert.ok(sSwapNoSteps.scale < 0.75, `no-step scale must drop on GPU-bound phone frames despite swapchain wait (got ${sSwapNoSteps.scale})`)
}

// ── 2. clearWay: deduplicates integer cells while never skipping a 1-cell wall ──
{
  let probes = 0
  const freeOpen = clearWay(() => { probes++; return false }, [0.2, 50.2, 0.2], [100, 0, 0])
  assert.equal(freeOpen, 1)
  assert.ok(probes <= 125, `clearWay should deduplicate integer cells (got ${probes} probes for 100 cells)`)

  // Thin 1-cell vertical wall at x = 40 (world cell [40, 41)): must always be detected!
  const freeWall = clearWay((x) => Math.floor(x) === 40, [0.5, 50.5, 0.5], [100, 0, 0])
  assert.ok(freeWall > 0.3 && freeWall < 0.4, `clearWay must catch 1-cell wall at x=40 (got free=${freeWall})`)
}

// ── 3. trafficObstacleGap: perpendicular deadlock tie-breaker without allowing overlap ──
{
  // Two stopped cars meeting at ~90 deg with positive clearance (gap ~ 5 cells).
  const a = { x: 0, z: 0, hx: 1, hz: 0, halfL: 23, halfW: 10, v: 0, id: 10 }
  const b = { x: 38, z: 0, hx: 0, hz: 1, halfL: 23, halfW: 10, v: 0, id: 20 }
  const gapA = trafficObstacleGap(a, { x: b.x, z: b.z, hx: b.hx, hz: b.hz, long: b.halfL, wide: b.halfW, v: b.v, id: b.id })
  const gapB = trafficObstacleGap(b, { x: a.x, z: a.z, hx: a.hx, hz: a.hz, long: a.halfL, wide: a.halfW, v: a.v, id: a.id })
  assert.equal(gapA, Infinity, 'lower-id stopped car yields/breaks perpendicular deadlock')
  assert.equal(gapB, Infinity, 'car b is not behind a')

  // If already penetrating (gap <= -2), tie-breaker must NOT allow driving through.
  const bPen = { x: 25, z: 0, hx: 0, hz: 1, long: 23, wide: 10, v: 0, id: 20 }
  const gapPen = trafficObstacleGap(a, bPen)
  assert.ok(gapPen < 0, `penetrating car must still report negative gap (got ${gapPen})`)

  // #155 Columbus Ave corner-sweep overlap: city bus in lane 2 bending onto a turn sweeps into stopped grey saloon in lane 1.
  const saloon = { x: 522249.6, z: 664522.9, heading: -0.156, halfL: 23.5, halfW: 10.5 }
  const busBefore = { x: 522257.0, z: 664556.0, heading: -0.156, halfL: 55, halfW: 13 }
  const busTurning = { x: 522260.8, z: 664554.4, heading: -0.78, halfL: 55, halfW: 13 }
  assert.equal(stepDeepensOverlap(busBefore, busTurning, saloon), true, 'turning bus sweeping into adjacent-lane saloon must be blocked (#155)')
  const busStraight = { x: 522261.0, z: 664555.4, heading: -0.156, halfL: 55, halfW: 13 }
  assert.equal(stepDeepensOverlap(busBefore, busStraight, saloon), false, 'parallel bus staying in lane 2 must not be blocked')
}

// ── 4. street() open(r): short building-stub rejection & lane-width building trim ──
{
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const lifeSquare = {
    walk: [],
    roads: [
      // Short 11.3-cell one-way road stub clear at s=0 (x=0..5), entering solid brick wall at x>=8 (exact 101 1st St failure mode).
      [175507524, 1, 2, 4, 0x39, [], 0, 0, 0, 11.3, 0],
      // Two-way 2-lane road (y=42) running along +X at z=200: lane 0 (off=+16.5 -> z=216.5) is clear; lane 1 (off=+49.5 -> z=249.5) clips brick wall at z>=255 on its right edge (+9).
      [88572905, 3, 4, 2, 0x38, [], 0, 0, 200, 100, 200],
      // Clean open road along +X at z=-200.
      [88572906, 5, 6, 2, 0x39, [], 0, 0, -200, 100, -200],
    ],
    park: [],
    rail: [],
    heads: [],
  }
  globalThis.Worker = class { postMessage() {} terminate() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(lifeSquare), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  try {
    const noopPieces = { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} }
    const noopAlive = { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} }
    const noopHud = { cue: () => ({ remove() {} }), notice() {} }
    const noopInput = { held: () => false, always: () => () => {} }
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: {
        ground_at: () => 42,
        feet_at: (x, z) => {
          // Building wall at x >= 8 around z=0, and at z >= 255 around z=200.
          if (Math.abs(z) < 80 && x >= 8) return 240
          if (z >= 255) return 240
          return 43
        },
        world_kind: (x, y, z) => {
          if (y >= 43 && Math.abs(z) < 80 && x >= 8) return 8 // BRICK
          if (y >= 43 && z >= 255) return 8 // BRICK
          return 0
        },
        top_at: () => 6,
      },
      hour: () => 12,
      rain: () => 0,
      clock: () => 1000,
      shocks: [],
      bodies: () => [],
      feet: () => null,
      pieces: noopPieces,
      alive: noopAlive,
      hud: noopHud,
      input: noopInput,
    })
    const view = { eye: [0, 60, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.frame(0.016, view)
    await new Promise((r) => setTimeout(r, 25))
    st.frame(0.016, view)
    await new Promise((r) => setTimeout(r, 25))
    st.frame(0.016, view)
    const listed = st.roads(0, 0, 500)
    const stub = listed.find((r) => r.key === '175507524/1/2')
    const trimmed = listed.find((r) => r.key === '88572905/3/4')
    const clean = listed.find((r) => r.key === '88572906/5/6')
    assert.ok(stub, 'short stub road loaded')
    assert.equal(stub.open, false, 'short road stub entering solid building at s=len must be closed (not open)')
    assert.ok(trimmed, 'wall-grazing road loaded')
    assert.equal(trimmed.open, true, 'road with 1 clear lane stays open')
    assert.equal(trimmed.lanes, 1, 'outer lane whose right edge (+9 cells) hits brick wall must be trimmed')
    assert.ok(clean && clean.open && clean.lanes === 2, 'clear 2-lane road remains open with 2 lanes')
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// ── 5. recorder.onPresented: async JPEG capture capped on longest edge (#155) ──
{
  const origDoc = globalThis.document
  const origFR = globalThis.FileReader
  let outW = 0, outH = 0, blobMime = '', syncResolved = false
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      return {
        set width(v) { outW = v },
        set height(v) { outH = v },
        getContext() { return { drawImage() {} } },
        toBlob(cb, mime) { blobMime = mime; cb({ size: 42 }) },
      }
    },
  }
  globalThis.FileReader = class {
    readAsDataURL() { this.result = 'data:image/jpeg;base64,AA=='; this.onload?.() }
  }
  try {
    const rec = createRecorder({
      build: 'test', localRealm: null, bay: false,
      env: () => ({}), release: async () => null, gpuFaults: () => [],
      input: { top: 'play', held: () => false, stick: [0, 0] },
      pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, fov: () => 60,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      march: { pickDrawn: async () => null },
      me: { on: false, feet: null, aloft: false, canopy: false },
      alive: { riding: null, things: [], struck: [], where: () => null, telemetry: null, damage: () => null },
      street: () => null,
      worldStats: () => ({ wanted: 0, stale: 0, ready: 0, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
      mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
      perf: () => ({ frameMs: 16.7, gpuMs: 4, cpuMs: 12, workCpuMs: 6, presentWaitMs: 6, scale: 1, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
      settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
      clock: () => 0, groundAt: () => 0, topAt: () => 0, worldKind: () => 0, whereLabel: () => '',
      endpointBase: null,
    })
    const p = rec.captureCanvas(960).then((u) => { syncResolved = true; return u })
    rec.onPresented({ width: 1320, height: 2265 })
    assert.equal(syncResolved, false, 'feedback screenshot encode must yield out of onPresented (no sync rAF stall)')
    const url = await p
    assert.equal(url, 'data:image/jpeg;base64,AA==')
    assert.equal(blobMime, 'image/jpeg', 'feedback screenshot must encode as JPEG (no iOS WebP->double-PNG fallback)')
    assert.ok(Math.max(outW, outH) === 960 && outW < 600, `portrait 1320x2265 must cap longest edge to 960 (got ${outW}x${outH})`)
  } finally {
    globalThis.document = origDoc
    globalThis.FileReader = origFR
  }
}

// ── 6. walkGraph: route AABB clip, spatial shock culling, and fast countRing3 ──
{
  const wg = createWalkGraph()
  const walk = []
  let id = 1
  for (let gx = -2400; gx <= 2400; gx += 400) {
    for (let gz = -2400; gz <= 2400; gz += 400) {
      const a = id++, b = id++
      walk.push([a, b, 0, 80, gx, gz, gx + 320, gz])
    }
  }
  wg.addSquare('sq', { walk, roads: [] })
  const farCrash = [{ at: [2200, 0, 2200], radius: 15, t: 99.6 }]
  const r0 = wg.query([0, 0], { reach: 1400, t: 100, hour: 17.25, rain: 0 })
  assert.ok(r0.people.length > 0, 'walkGraph returns residents near origin')
  const p0 = r0.people[0]
  const nearCrash = [{ at: [p0.x, 0, p0.z], radius: 15, t: 99.6 }]
  const rFar = wg.query([0, 0], { reach: 1400, t: 100, hour: 17.25, rain: 0, crashShocks: farCrash })
  const rNear = wg.query([0, 0], { reach: 1400, t: 100, hour: 17.25, rain: 0, crashShocks: nearCrash })
  assert.equal(rFar.people.length, r0.people.length, 'distant crash shock must not drop or alter nearby residents')
  assert.ok(rNear.people.some((p) => p.flinch > 0 || p.down > 0 || p.frozen), 'nearby crash shock still triggers pedestrian startle')
  const ring3 = wg.countRing3([0, 0], { reach: 3000, hour: 17.25, rain: 0 })
  assert.ok(ring3 > 0 && ring3 <= 240, `countRing3 reports macro Ring-3 count cleanly (got ${ring3})`)
}

// ── 7. Building demolition & tall-tower collapse crash/perf regressions ──
{
  // 7a. `Edit::Boxes` wire format (`edits.ts` tag 5, `told.ts` EDIT_BOXES = 15) roundtrip.
  const boxWords = new Int32Array([10, 26, 40, 56, 20, 36, 0, 26, 42, 40, 56, 20, 36, 0])
  const toldBuf = new Uint32Array(2 + 6 + boxWords.length)
  toldBuf[0] = 15 // EDIT_BOXES
  toldBuf[1] = 6 + boxWords.length
  toldBuf.set([10, 40, 20, 42, 56, 36].map((v) => v >>> 0), 2)
  toldBuf.set(new Uint32Array(boxWords.buffer), 8)
  const parsed = readTold(toldBuf)
  assert.equal(parsed.edits.length, 1, 'told.read decodes EDIT_BOXES record (tag 15)')
  assert.equal(parsed.edits[0].boxes, true, 'EDIT_BOXES sets boxes=true flag')
  assert.deepEqual(parsed.edits[0].box, [10, 40, 20, 42, 56, 36])
  const e = boxEdit(parsed.edits[0].runs, parsed.edits[0].box)
  assert.equal(e.words[0], 5, 'edits.boxes encodes tag 5')
  assert.equal(e.words[1], 2, 'edits.boxes encodes 2 BoxRun entries')
  const packed = streamEdits([e, rowsEdit(new Int32Array([0, 1, 2, 3, 4]), [0, 2, 3, 1, 3, 4])])
  assert.equal(packed[0], 5, 'streamEdits preserves tag 5 BoxRun stream')
  assert.equal(packed.length, e.words.length + 7, 'streamEdits concatenates tag 5 BoxRun and tag 1 Rows streams')

  // 7b. `tellCore` (`writeCoreEdits`) WASM memory growth safety: growing memory inside `edits_room`
  // detaches the prior `ArrayBuffer`; `writeCoreEdits` must write into the live post-growth buffer.
  {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 })
    const beforeBuf = memory.buffer
    const roomOffset = 65536 + 256 // inside the freshly grown page 1
    let appliedAfter = null
    let grewInEditsRoom = false
    const standInCore = {
      memory,
      edits_room(len) {
        assert.equal(len, 6)
        memory.grow(1)
        grewInEditsRoom = true
        return roomOffset
      },
      world_edit(after) {
        appliedAfter = after
      },
    }
    const words = new Int32Array([1, 1, 10, 20, 30, 40])
    writeCoreEdits(standInCore, words)
    assert.equal(grewInEditsRoom, true, 'stand-in edits_room grew WASM linear memory')
    assert.equal(beforeBuf.byteLength, 0, 'growing WASM memory detached the pre-call ArrayBuffer')
    assert.equal(appliedAfter, -1, 'writeCoreEdits calls world_edit(-1) after copying edit words')
    assert.deepEqual(
      Array.from(new Int32Array(memory.buffer, roomOffset, words.length)),
      Array.from(words),
      'writeCoreEdits writes edit words into the live post-growth ArrayBuffer',
    )
  }

  // 7c. `crumbs.ts` dust/burst caps: huge demolition dust counts never spin millions of Math.random() calls on main thread.
  const crumbsSrc = await readFile(new URL('../../engine/page/crumbs.ts', import.meta.url), 'utf8')
  assert.ok(crumbsSrc.includes('Math.min(72, amount * 3)'), 'crumbs.ts dust() caps burst particles per dust event')
  assert.ok(crumbsSrc.includes('Math.min(Math.max(0, Math.round(count)), 1024)'), 'crumbs.ts burst() caps particles per burst')
}

// ── 8. recorder hold windows: harness screenshots suppressed while real stalls still fire (#255) ──
{
  const rec = createRecorder({
    build: 'test', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { top: 'play', held: () => false, stick: [0, 0] },
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, fov: () => 60,
    view: () => ({ eye: [0, 0, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, things: [], struck: [], where: () => null, telemetry: null, damage: () => null },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 0, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16.7, gpuMs: 8, cpuMs: 6, workCpuMs: 6, presentWaitMs: 0, scale: 0.65, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0, groundAt: () => 0, topAt: () => 0, worldKind: () => 0, whereLabel: () => '',
    endpointBase: null,
  })
  // Holds and frames share one clock here, as in a page: since 0bee4739c a hold hides only the time up to its end,
  // and the rest of the frame that spans it still counts.
  const realNow = performance.now.bind(performance)
  const pastGrace = realNow() + 5000
  let clock = pastGrace
  performance.now = () => clock
  const frame = (gapMs, at) => { clock = pastGrace + at; rec.frame(0.1, gapMs, clock) }

  // 8a. Nested beginHold/endHold suppresses stalls during hold AND on the first bridging frame after endHold.
  const hOuter = rec.beginHold('captureComposite')
  const hInner = rec.beginHold('shotBuffer')
  frame(320, 0)
  rec.endHold(hInner)
  // Outer hold still active -> still suppressed.
  frame(290, 300)
  clock = pastGrace + 640
  rec.endHold(hOuter)
  // Bridging frame right after outer endHold -> only the 10 ms after the hold count, so its 350 ms gap is not a stall.
  frame(350, 650)
  assert.equal(rec.anomalies.filter((a) => a.kind === 'frame_stall').length, 0, 'held & bridging frames must not emit frame_stall')
  assert.equal(rec.summary().stalls, 0, 'held & bridging frames must not increment stalls')
  assert.ok(rec.summary().worstGapMs <= 10, `held time must not pollute worstGapMs (${rec.summary().worstGapMs})`)

  // 8b. Unheld frame immediately after the bridging frame still detects real stalls > 150 ms.
  frame(240, 890)
  assert.equal(rec.anomalies.filter((a) => a.kind === 'frame_stall').length, 1, 'real unheld stall after hold must still emit frame_stall')
  assert.equal(rec.summary().stalls, 1, 'real unheld stall increments stalls')
  assert.equal(rec.summary().worstGapMs, 240, 'real unheld stall records worstGapMs')

  // 8c. Timed hold(ms) also suppresses gaps while active.
  rec.clear()
  clock = pastGrace + 6000
  rec.hold(400, 'timed-shot')
  frame(310, 6310)
  assert.equal(rec.anomalies.filter((a) => a.kind === 'frame_stall').length, 0, 'timed hold(ms) suppresses frame_stall while active')
  performance.now = realNow
}

// ── 9. iPhone driving stutter regressions (real core.wasm Bay no-alloc + acoustics/CarPlay/walk-in pacing) ──
{
  // 9a. Real core.wasm in Bay mode with phone budget (`keep_limit = 8`) and 24 walk-in-style `Runs` edits
  // across 24 distinct 64³ sectors: `world_kind`, `world_solid`, `world_under`, and `acoustics_probe_room`
  // must never build/thrash 512 KB `Ground::kept` or 172 KB `Sector::Bits` sectors.
  const wasmBytes = await readFile(new URL('../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  core.bay_begin()
  core.world_budget(2, 8, 48, 1200)

  const gw = 65, gstep = 10, tw = 129, tstep = 5
  const total = 64 + gw * gw * 2 + tw * tw * 4
  const buf = new ArrayBuffer(total)
  const dv = new DataView(buf)
  const u8 = new Uint8Array(buf)
  dv.setInt32(0, 0x31594142, true)
  dv.setInt32(16, gstep, true); dv.setInt32(20, gw, true); dv.setInt32(24, 0, true); dv.setInt32(28, 0, true)
  dv.setInt32(32, tstep, true); dv.setInt32(36, tw, true); dv.setInt32(40, 0, true); dv.setInt32(44, 0, true)
  let off = 64
  for (let i = 0; i < gw * gw; i++) dv.setInt16(off + i * 2, 20, true)
  off += gw * gw * 2
  for (let i = 0; i < tw * tw; i++) dv.setInt16(off + i * 2, 20, true)
  off += tw * tw * 2
  u8.fill(1, off, off + tw * tw); off += tw * tw
  u8.fill(24, off, off + tw * tw)
  const ptr = core.bay_room(u8.length)
  wasmView(Uint8Array, core.memory, ptr, u8.length).set(u8)
  assert.equal(core.bay_load(), 1, 'synthetic Bay pack loads cleanly')

  const BRICK_OWN = 8 | (1 << 4)
  for (let s = 0; s < 24; s++) {
    const sx = (s % 6) * 64 + 8
    const sz = Math.floor(s / 6) * 64 + 8
    const runs = []
    for (let y = 20; y < 30; y++) {
      for (let z = sz; z < sz + 8; z++) runs.push(sx, sx + 12, y, z, BRICK_OWN)
    }
    const words = new Int32Array(2 + runs.length)
    words[0] = 1 // Edit::Runs
    words[1] = runs.length / 5
    words.set(runs, 2)
    writeCoreEdits(core, words)
  }

  for (let pass = 0; pass < 2; pass++) {
    for (let s = 0; s < 24; s++) {
      const sx = (s % 6) * 64 + 10
      const sz = Math.floor(s / 6) * 64 + 10
      assert.equal(core.world_kind(sx, 24, sz), BRICK_OWN, `world_kind matches Runs edit in sector ${s}`)
      assert.equal(core.world_solid(sx, 24, sz), 1, `world_solid matches Runs edit in sector ${s}`)
      assert.equal(core.world_under(sx, 35, sz, 20), 30, `world_under matches Runs edit in sector ${s}`)
    }
  }
  core.acoustics_probe_room(74.5, 25.5, 74.5, 0, 32, 320)
  assert.equal(core.core_mem_stat(5), 0, 'Bay world_kind/solid/under/acoustics must allocate 0 Ground::kept (512 KB) cells')
  assert.equal(core.core_mem_stat(4), 0, 'Bay world_kind/solid/under/acoustics must allocate 0 Sector::Bits (172 KB) slots')

  // 9b. `sound/world.ts` driving acoustics probe cadence: <= 5 Hz while moving fast, <= 2 Hz stationary.
  let probeCalls = 0
  const stubVoice = {
    on: true,
    ready: true,
    set() {},
    play() {},
    hear: () => ({ gain: 0, pan: 0 }),
    listen() {},
    setAcoustics() {},
    setMusic() {},
    context: null,
  }
  const stubScene = {
    ground: () => 20,
    paving: () => 8,
    under: () => false,
    rain: () => 0,
    flames: () => new Float32Array(0),
    bodies: () => 0,
    making: () => false,
    kind: () => 0,
    hour: () => 21.5,
    inside: () => false,
    acoustics: {
      probeRoom() {
        probeCalls++
        return {
          enclosure: 0.2,
          rt60: 0.3,
          openSky: 0.8,
          meanDistM: 12,
          wetGain: 0.1,
          earlyGain: 0.1,
          brightness: 0.5,
          taps: [
            { delay: 0.01, gain: 0, pan: 0 },
            { delay: 0.02, gain: 0, pan: 0 },
            { delay: 0.03, gain: 0, pan: 0 },
            { delay: 0.04, gain: 0, pan: 0 },
          ],
        }
      },
      probePath: () => ({ occlusion: 0, lowpassHz: 20000, transmission: 1, diffraction: 0 }),
      updateListener() {},
      invalidate() {},
    },
  }
  const ears = hearing(stubVoice, stubScene, { music: false })
  // Drive at 22 m/s (220 cells/s) for 6 seconds at 60 Hz (360 frames).
  for (let f = 0; f < 360; f++) {
    ears.frame([f * (220 / 60), 35, 100], 0, 1 / 60)
  }
  assert.ok(probeCalls >= 25 && probeCalls <= 35, `driving acoustics probeRoom must stay capped near 5 Hz (got ${probeCalls} calls in 6 s)`)
  const beforeStationary = probeCalls
  for (let f = 0; f < 180; f++) {
    ears.frame([360 * (220 / 60), 35, 100], 0, 1 / 60)
  }
  const stationaryCalls = probeCalls - beforeStationary
  assert.ok(stationaryCalls >= 4 && stationaryCalls <= 8, `stationary acoustics probeRoom must stay capped near 2 Hz (got ${stationaryCalls} calls in 3 s)`)
}

console.log('iphone-perf-fixes: PASS (governor, clearWay, deadlock tie-breaker, short-stub & lane-width building clearance, corner-sweep overlap, async JPEG capture, walkGraph culling, demolition Edit::Boxes/tellCore/crumbs, recorder hold windows, Bay no-alloc single-cell queries & driving acoustics cadence)')
