// Deterministic regression tests for iPhone feedback anomalies (#347, session s-mx4ia4v7-lhnl4):
//   1. Standalone iOS PWA `--app-h` viewport handling in `recorder.ts` (`effectiveHudViewport` + `auditHudLayout`)
//   2. Portrait driving HUD clearance in `play-hud.ts` (`.drive-util` & `[data-act="repair"]` clear `[data-panel="drive-hud"]` & `#where`)
//   3. Post-stall / tab-resume pedestrian snap-teleport guard in `street.ts` + stale `latestFolk` flush in `recorder.ts`
//   4. Swept living-vehicle blocker stall recycle in `street.ts` (`findSweptBlocker` -> `sweptVehicleStall`)
//   5. Volumetric spherical front-hemisphere soft-particle depth fade in `puffs.ts`
//   6. The iPhone bundle of December 5, 2026 (#707): a report reads its pick from the drawn frame and never draws one
//      (the draw compiled a pipeline and froze the page 6.6 s), and the crash box writes at once when the memory it
//      can see climbs, and keeps the garage's phases and each first draw with a shade pipeline (a tab died at Avenue
//      Body Shop's door with none of these on record).
//
//   node kits/test/feedback-anomalies.mjs
import { readFile } from 'node:fs/promises'
import { auditHudLayout, CRASH_MEMORY_JUMP_BYTES, CRASH_STORAGE_KEY, createRecorder, effectiveHudViewport, fitBeaconPayload, isVehicleStuckAnomaly } from '../../engine/page/recorder.ts'
import { puffs } from '../../engine/page/puffs.ts'
import { street } from '../open-world/street/index.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ── 1. Standalone iOS PWA hud_safe_area (`effectiveHudViewport`) ─────────────
console.log('1. Standalone iOS PWA --app-h HUD safe-area audit (recorder.ts)')
{
  const safe = { top: 62, right: 0, bottom: 34, left: 0 }
  const bottomControls = [
    { name: '#ask-row', left: 14, top: 861, right: 61, bottom: 908 },
    { name: '[data-panel="summon"] button', left: 66, top: 864, right: 110, bottom: 908 },
  ]
  const rawAudit = auditHudLayout(bottomControls, [440, 894], safe)
  check(
    rawAudit.safeViolations.length === 2,
    `raw innerHeight [440, 894] reproduces both clip-bottom reports (got ${rawAudit.safeViolations.length})`,
  )

  const vp = effectiveHudViewport(440, 894, '956px')
  check(vp[0] === 440 && vp[1] === 956, `effectiveHudViewport expands standalone iOS height to [440, 956] (got [${vp.join(', ')}])`)

  const fixedAudit = auditHudLayout(bottomControls, vp, safe)
  check(
    fixedAudit.safeViolations.length === 0 && fixedAudit.overlaps.length === 0,
    `standalone iOS bottom HUD buttons pass safe-area audit with 0 violations (got ${fixedAudit.safeViolations.length})`,
  )

  const badControl = [{ name: '#bad-bottom', left: 14, top: 886, right: 61, bottom: 930 }]
  const badAudit = auditHudLayout(badControl, vp, safe)
  check(
    badAudit.safeViolations.length === 1 && badAudit.safeViolations[0].edges.includes('safe-bottom'),
    `genuine safe-bottom encroachment (bottom=930 > 956-34=922) still triggers violation`,
  )

  const kbVp = effectiveHudViewport(440, 611, '956px')
  check(
    kbVp[0] === 440 && kbVp[1] === 611,
    `virtual-keyboard shrunk viewport (611 vs 956) is not falsely expanded (got [${kbVp.join(', ')}])`,
  )
}

// ── 2. Portrait driving HUD clearance (`play-hud.ts`) ────────────────────────
console.log('2. Portrait driving HUD clearance (play-hud.ts)')
{
  const src = await readFile(new URL('../../engine/page/play-hud/play-hud.css', import.meta.url), 'utf8')
  const utilMatch = src.match(/html\[data-hud\]\.driving\s+\[data-panel="living"\]\s+\.drive-util\s*\{[^}]*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*(\d+)px\)/)
  const repairMatch = src.match(/html\[data-hud\]\.driving\s+\[data-panel="living"\]\s+\.drive-util\s+\[data-act="repair"\]\s*\{[^}]*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*(\d+)px\)/)
  const utilOff = utilMatch ? Number(utilMatch[1]) : -1
  const repairOff = repairMatch ? Number(repairMatch[1]) : -1

  check(utilOff >= 88 && repairOff >= 140, `portrait drive-util (+${utilOff}px) and repair (+${repairOff}px) offsets clear drive-hud`)

  const safe = { top: 62, right: 0, bottom: 34, left: 0 }
  // Exact iPhone 16 Pro Max (440x956) portrait driving HUD geometry (matching s-mx4ia4v7-lhnl4)
  const portraitDriveHud = [
    { name: '[data-panel="drive-hud"]', left: 204, top: 76, right: 318, bottom: 144 },
    { name: '#where', left: 14, top: 62 + 139, right: 14 + (440 - 82), bottom: 62 + 139 + 31 },
    { name: '[data-panel="living"] button', left: 226, top: 62 + utilOff, right: 270, bottom: 62 + utilOff + 44 },
    { name: '[data-panel="living"] repair', left: 440 - 14 - 44, top: 62 + repairOff, right: 440 - 14, bottom: 62 + repairOff + 44 },
  ]
  const audit = auditHudLayout(portraitDriveHud, [440, 956], safe)
  check(
    audit.overlaps.length === 0 && audit.safeViolations.length === 0,
    `iPhone 16 Pro Max portrait driving HUD has 0 overlaps and 0 safe-area violations (overlaps=${audit.overlaps.length}, safe=${audit.safeViolations.length})`,
  )
}

// ── 3a. Post-stall pedestrian snap-teleport guard (`street.ts`) ──────────────
console.log('3a. street.ts pedestrians do not snap-teleport on frame stall / pause resume')
{
  const wasmBytes = await readFile(new URL('../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  core.nav_bake_area(cx, cz, 3, 64)

  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const walks = []
  for (let k = -2; k <= 2; k++) walks.push([100 + k * 2, 101 + k * 2, 0, 100, cx - 220, cz + k * 4, cx + 220, cz + k * 4])
  const sq = { walk: walks, roads: [], park: [], rail: [], heads: [] }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  let clockSec = 1000
  let simSec = 0
  const shocks = []
  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: core,
      hour: () => 13,
      rain: () => 0,
      clock: () => clockSec,
      shocks,
      bodies: () => [],
      settled: () => [],
      feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    const view = { eye: [cx, fy + 16, cz], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.warmAt(cx, cz)
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10))

    // Warm up 1.5 s, trigger a nearby shock so pedestrians flee away from their nominal route, run 2.5 s more
    for (let i = 0; i < 90; i++) { simSec += 1 / 60; clockSec += 1 / 60; st.folk(view, simSec) }
    shocks.push({ at: [cx + 40, fy, cz], radius: 20, t: clockSec })
    let prePause = []
    for (let i = 0; i < 150; i++) {
      simSec += 1 / 60
      clockSec += 1 / 60
      if (i === 149) prePause = st.folk(view, simSec).map((p) => ({ seed: p.seed, x: p.at[0], z: p.at[2] }))
      else st.folk(view, simSec)
    }
    const preBySeed = new Map(prePause.map((p) => [p.seed, p]))

    // Inject a 4.0 s frame stall (both simSec and clockSec jump by 4.0 s simultaneously)
    simSec += 4.0
    clockSec += 4.0
    const postPause = st.folk(view, simSec).map((p) => ({ seed: p.seed, x: p.at[0], z: p.at[2] }))
    let compared = 0
    let maxJump = 0
    for (const p of postPause) {
      const prev = preBySeed.get(p.seed)
      if (!prev) continue
      compared++
      const d = Math.hypot(p.x - prev.x, p.z - prev.z)
      if (d > maxJump) maxJump = d
    }
    check(
      compared >= 1 && maxJump < 15,
      `4.0 s frame stall keeps ${compared} fleeing pedestrian(s) continuous (max jump=${maxJump.toFixed(1)} cells < 15)`,
    )

    // Now simulate Time Rewind (clockSec jumps -4.0 s while simSec steps 1/60 s): must still reset to nominal route
    const preRewind = new Map(postPause.map((p) => [p.seed, p]))
    simSec += 1 / 60
    clockSec -= 4.0
    const postRewind = st.folk(view, simSec).map((p) => ({ seed: p.seed, x: p.at[0], z: p.at[2] }))
    let maxRewindMove = 0
    for (const p of postRewind) {
      const prev = preRewind.get(p.seed)
      if (!prev) continue
      const d = Math.hypot(p.x - prev.x, p.z - prev.z)
      if (d > maxRewindMove) maxRewindMove = d
    }
    check(
      maxRewindMove > 20,
      `Time Rewind (clock jump without sim pause) still resets pedestrians (max move=${maxRewindMove.toFixed(1)} cells > 20)`,
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// ── 3b. Stale `latestFolk` flush across > 1.5 s stall (`recorder.ts`) ────────
console.log('3b. recorder.ts flushes stale latestFolk across > 1.5 s stall without hiding real teleports')
{
  const origEngine = globalThis.engine
  let pedX = 100
  const folkSource = () => [{ seed: 42, at: [pedX, 50, 100], walking: 1, pace: 12 }]
  globalThis.engine = { folk: { from: [folkSource] } }
  try {
    const rec = createRecorder({
      build: 'test',
      localRealm: 'sf',
      bay: true,
      env: () => ({}),
      release: async () => 'test',
      gpuFaults: () => [],
      pose: { x: 100, y: 66, z: 100, yaw: 0, pitch: 0 },
      fov: () => 60,
      view: () => ({ eye: [100, 66, 100], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }),
      march: { pickDrawn: async () => null },
      me: { on: true, feet: { at: [100, 50, 100], yaw: 0, speed: 0 }, aloft: false, canopy: false, figure: null },
      input: { top: 'walk', held: () => false, stick: [0, 0] },
      alive: { things: [], riding: null, struck: [], where: () => null, damage: () => null, telemetry: null },
      street: () => null,
      worldStats: () => ({ wanted: 0, stale: 0, ready: 0, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
      mended: () => ({ movers: 0, makers: 0 }),
      tileFails: () => 0,
      perf: () => ({ frameMs: 16, gpuMs: 8, cpuMs: 4, scale: 1, bodies: 0, loose: 0, burning: 0, paused: false, resting: false, mapOpen: false, firstStill: false }),
      settings: () => ({ hour: 13, rain: 0, fog: 0, graphics: 'high', hud: null }),
      clock: () => 1000,
      groundAt: () => 50,
      topAt: () => 6,
      worldKind: () => 0,
      whereLabel: () => 'Test St',
      endpointBase: null,
    })

    // Frame 1 at t = 1000: recorder binds wrapper; folk.draw runs AFTER telemetry.frame (as in main.ts)
    rec.frame(0.016, 16, 1000)
    globalThis.engine.folk.from[0]()
    // Frame 2 at t = 2100: baselines ped #42 at x=100
    rec.frame(0.016, 16, 2100)
    globalThis.engine.folk.from[0]()

    // Frame 3 at t = 42100: 40 s iOS suspend resume (`gapMs = 40000`).
    // `latestFolk` is still stale (x=100) during `rec.frame`, then `folk.draw` updates pedX=450 (+35 m).
    rec.frame(0.05, 40_000, 42_100)
    pedX = 450
    globalThis.engine.folk.from[0]()

    // Frame 4 at t = 43200 (1.1 s later): baselines fresh x=450 -> must emit 0 pedestrian_glitch!
    rec.frame(0.016, 16, 43_200)
    globalThis.engine.folk.from[0]()
    const postStallGlitches = rec.anomalies.filter((a) => a.kind === 'pedestrian_glitch')
    check(
      postStallGlitches.length === 0,
      `40 s suspend resume emits 0 false pedestrian_glitch teleports (got ${postStallGlitches.length})`,
    )

    // Frame 5 at t = 44300 (normal 16 ms frame): genuine 20 m teleport inside 60 m watch radius MUST still fire!
    pedX = 650
    globalThis.engine.folk.from[0]()
    rec.frame(0.016, 16, 44_300)
    const realGlitches = rec.anomalies.filter((a) => a.kind === 'pedestrian_glitch' && a.detail?.subtype === 'teleport')
    check(
      realGlitches.length === 1,
      `genuine mid-play 20 m teleport still triggers pedestrian_glitch (got ${realGlitches.length})`,
    )
  } finally {
    globalThis.engine = origEngine
  }
}

// ── 4. Swept living-vehicle blocker stall recycle (`street.ts`) ──────────────
console.log('4. street.ts recycles traffic car permanently blocked by swept living vehicle')
{
  function encodeSingleRun(n, paletteIndex = 0) {
    const bytes = []
    let v = n
    do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
    bytes.push(paletteIndex & 127)
    return Buffer.from(bytes).toString('base64')
  }
  const makeCar = (id) => {
    const runs = encodeSingleRun(44 * 15 * 18, 0)
    return {
      name: `grey ${id}`,
      kind: 'car',
      size: [44, 15, 18],
      body: { palette: [0, 12], runs },
      motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
      looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs }],
      variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' },
    }
  }
  const saloon = makeCar('saloon')
  // Single-lane closed loop around (650, 250); park a stationary living car right on the eastbound leg at (680, 250)
  const sq = {
    walk: [],
    roads: [
      [100, 1, 2, 1, 0x30, [101, 3], 0, 350, 250, 950, 250],
      [101, 2, 3, 1, 0x30, [102, 4], 0, 950, 250, 950, 650],
      [102, 3, 4, 1, 0x30, [103, 1], 0, 950, 650, 350, 650],
      [103, 4, 1, 1, 0x30, [100, 2], 0, 350, 650, 350, 250],
    ],
    park: [],
    rail: [],
    heads: [],
  }
  // Two living vehicles ahead with slight creep speed (`lead >= 2.5`) so `waitReason` stays undefined
  // (reproducing the non-obstruction `wait='vehicle'` stall that reached 12.2 s -> 18.6 s in s-mx4ia4v7-lhnl4)
  const b1 = {
    id: 998,
    alive: true,
    controls: 'drive',
    size: [52, 16, 28],
    born: { size: [52, 16, 28], low: [0, 0, 0], com: [26, 8, 14] },
    state: { speed: 3.0 },
  }
  const b2 = {
    id: 999,
    alive: true,
    controls: 'drive',
    size: [52, 16, 28],
    born: { size: [52, 16, 28], low: [0, 0, 0], com: [26, 8, 14] },
    state: { speed: 3.0 },
  }
  const poses = new Map([
    [b1, { at: [0, 41, 0], front: [1, 0, 0], rot: [0, 0, 0, 1] }],
    [b2, { at: [0, 41, 0], front: [1, 0, 0], rot: [0, 0, 0, 1] }],
  ])

  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }] }), { status: 200 })
    if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  let clockSec = 1000
  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: {
        ground_at: () => 40,
        feet_at: () => 41,
        world_kind: (_x, y) => (y < 41 ? 6 : 0),
        top_at: () => 6,
      },
      hour: () => 13,
      rain: () => 0,
      clock: () => clockSec,
      shocks: [],
      bodies: () => [],
      feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: {
        things: [b1, b2],
        riding: null,
        where: (th) => poses.get(th) ?? null,
        spawn: async () => ({ alive: false }),
        place() {},
        kick() {},
        vanish() {},
        hit() {},
        mount() {},
      },
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    // Camera directly watching the blocked lane (`!unseen`)
    const view = { eye: [560, 80, 267], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.frame(0.05, view)
    await new Promise((r) => setTimeout(r, 30))
    st.frame(0.05, view)
    await new Promise((r) => setTimeout(r, 30))

    let targetId = 0
    let sawBlocked = false
    let sawRetiring = false
    let poppedVisible = false
    let recycledUnseen = false
    let maxVehicleStuck = 0
    let stuckAnomalies = 0
    // Up to 60 s for a car to drive round to the stretch, then 30 s of blocking it: it was found after 25 s, and the run ended on it.
    for (let i = 0, held = 0; i < 1200 && held < 600; i++) {
      if (targetId) held++
      clockSec += 0.05
      st.frame(0.05, view)
      const snaps = st.snapshot(650, 250, 1200).filter((c) => c.kind === 'traffic')
      if (!targetId) {
        // 640 on: turned round, the car is then over the 60 cells behind the eye that still count as seen.
        const cand = snaps.find((c) => c.road === '100/1/2' && c.x > 640 && c.x < 780)
        if (cand) {
          const tip = cand.x + cand.long / 2
          check(!st.snapshot(tip, cand.z, 4).some((c) => c.id === cand.id) &&
            st.snapshot(tip, cand.z, 4, 'extent').some((c) => c.id === cand.id) &&
            !st.snapshot(tip + cand.wide, cand.z, 4, 'extent').some((c) => c.id === cand.id),
            'recovery snapshots include a vehicle tip outside the center query')
          targetId = cand.id
          poses.set(b1, { at: [cand.x + 52, 41, cand.z + 12], front: [1, 0, 0], rot: [0, 0, 0, 1] })
          poses.set(b2, { at: [cand.x + 52, 41, cand.z - 12], front: [1, 0, 0], rot: [0, 0, 0, 1] })
        }
      } else {
        const car = snaps.find((c) => c.id === targetId)
        if (!car) { poppedVisible = true; break }
        if (car.wait === 'vehicle' && !car.waitReason && car.stuck > 2) sawBlocked = true
        if (sawBlocked && car.wait === 'queue' && car.stuck === 0) { sawRetiring = true; break }
        if (car.stuck > maxVehicleStuck) maxVehicleStuck = car.stuck
        if (isVehicleStuckAnomaly(car)) stuckAnomalies++
      }
    }
    // Turn camera away (`unseen` = true): retiring car must vanish on the very next frame (#379).
    if (sawRetiring) {
      view.forward = [-1, 0, 0]
      view.right = [0, 0, -1]
      clockSec += 0.05
      st.frame(0.05, view)
      const snapsAfter = st.snapshot(650, 250, 1200).filter((c) => c.kind === 'traffic')
      recycledUnseen = !snapsAfter.some((c) => c.id === targetId)
    }
    check(
      sawBlocked && sawRetiring && !poppedVisible && recycledUnseen,
      `traffic car #${targetId} enters retiring while visible without popping out, then recycles immediately when unseen (sawBlocked=${sawBlocked}, sawRetiring=${sawRetiring}, poppedVisible=${poppedVisible}, recycledUnseen=${recycledUnseen})`,
    )
    check(
      maxVehicleStuck <= 11.6 && stuckAnomalies === 0,
      `vehicle stall transitions before 12 s threshold with 0 vehicle_stuck anomalies (max stuck=${maxVehicleStuck.toFixed(2)}s, anomalies=${stuckAnomalies})`,
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// ── 5. Volumetric spherical front-hemisphere soft-particle fade (`puffs.ts`) ─
console.log('5. puffs.ts volumetric spherical front-hemisphere soft-particle depth fade')
{
  const shaders = []
  const fakeDevice = {
    createBuffer: (desc) => ({ size: desc.size, destroy() {} }),
    createShaderModule: (desc) => { shaders.push(desc.code); return { getCompilationInfo: async () => ({ messages: [] }) } },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    queue: { writeBuffer() {}, writeTexture() {} },
  }
  globalThis.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8, VERTEX: 32, STORAGE: 128 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  await puffs(fakeDevice, 'rgba16float')
  const puffWgsl = shaders.find((s) => s.includes('sphereZ')) ?? shaders.at(-1) ?? ''

  check(
    puffWgsl.includes('let sphereZ = sqrt(max(1.0 - r * r, 0.0))')
      && puffWgsl.includes('let volBlend = smoothstep(2.5, 8.0, in.radius)')
      && puffWgsl.includes('let frontZ = max(NEAR, fragLinearZ - frontSpan)')
      && puffWgsl.includes('if (in.more.w < 0.0)'),
    `puffs.ts WGSL shader compiles with spherical front-hemisphere fade & engine-flame bypass`,
  )
}

// ── 6. #707: a report never draws; the crash box catches a memory climb and the garage's phases ──
console.log('6. recorder.ts: report picks from the drawn frame; crash box writes on a memory climb and keeps garage phases (#707)')
{
  const kept = new Map()
  const store = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) }
  let wasm = 40 << 20, fromFrame = 0, drawn = 0
  const rec = createRecorder({
    build: 'test', localRealm: 'sf', bay: false,
    env: () => ({}), release: async () => 'test', gpuFaults: () => [],
    pose: { x: 100, y: 66, z: 100, yaw: 0, pitch: 0 }, fov: () => 60,
    view: () => ({ eye: [1000, 660, 1000], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => { fromFrame++; return { t: 50, material: 3, colour: 4 } }, pick: async () => { drawn++; return null } },
    me: { on: false, feet: null, aloft: false, canopy: false, figure: null },
    input: { top: 'moving', held: () => false, stick: [0, 0] },
    alive: { things: [], riding: null, rider: null, struck: [], where: () => null, damage: () => null, telemetry: null },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 8, cpuMs: 4, scale: 1, bodies: 0, loose: 0, burning: 0, paused: false, resting: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 13, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 1000, groundAt: () => 50, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'South Van Ness Ave',
    endpointBase: null, storage: store, heartbeatMs: 2000,
    crashState: () => ({ settingsOpen: false, feedbackOpen: false, debris: 0, smokeGrids: 0, smokeCells: 0, pageWasm: wasm, moverWasm: 0, makerWasm: [], gpu: null }),
  })
  rec.frame(0.016, 16, 1000)
  const first = rec.heartbeats
  wasm += CRASH_MEMORY_JUMP_BYTES / 2
  rec.frame(0.016, 16, 1300)
  const small = rec.heartbeats
  wasm += CRASH_MEMORY_JUMP_BYTES
  rec.frame(0.016, 16, 1600)
  const crumb = JSON.parse(kept.get(CRASH_STORAGE_KEY))
  check(first === 1 && small === 1 && rec.heartbeats === 2 && crumb.memory.pageWasm === wasm,
    `a climb of ${CRASH_MEMORY_JUMP_BYTES >> 20} MB or more is written at once, half that waits for the heartbeat (heartbeats ${first}, ${small}, ${rec.heartbeats}; crumb ${crumb.memory.pageWasm >> 20} MB)`)
  rec.event('garage_phase', { phase: 'arriving' })
  rec.frame(0.016, 16, 3700)
  const phased = JSON.parse(kept.get(CRASH_STORAGE_KEY))
  check(phased.events.some((e) => e.kind === 'garage_phase' && e.data?.phase === 'arriving'), `the crash box keeps the garage's phase (${JSON.stringify(phased.events.map((e) => e.kind))})`)
  rec.event('cold_draw', { n: 7 })
  const cold = JSON.parse(kept.get(CRASH_STORAGE_KEY))
  check(cold.events.some((e) => e.kind === 'cold_draw' && e.data?.n === 7), `a first draw with a shade pipeline is in the crash box at once (${JSON.stringify(cold.events.at(-1))})`)
  const r = await rec.report('', { screenshot: false, submit: false })
  check(fromFrame === 1 && drawn === 0 && r.payload.pick?.material === 3 && r.payload.pick?.distanceM === 5,
    `a report reads its pick from the drawn frame and draws none (from the frame ${fromFrame}, drawn ${drawn}, ${JSON.stringify(r.payload.pick && { material: r.payload.pick.material, distanceM: r.payload.pick.distanceM })})`)
  rec.enabled = false

  // Browser-mode (`deferPeriodic: true`) defers scale_changed, crash, and periodic heartbeats off rAF while keeping cold_draw immediate.
  let syncWrites = 0
  const deferMap = new Map()
  const deferStore = {
    getItem: (k) => deferMap.get(k) ?? null,
    setItem: (k, v) => { syncWrites++; deferMap.set(k, v) },
    removeItem: (k) => { deferMap.delete(k) },
  }
  const deferRec = createRecorder({
    env: () => ({}), release: async () => 'test', gpuFaults: () => [],
    pose: { x: 100, y: 66, z: 100, yaw: 0, pitch: 0 }, fov: () => 60,
    view: () => ({ eye: [1000, 660, 1000], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false, figure: null },
    input: { top: 'moving', held: () => false, stick: [0, 0] },
    alive: { things: [], riding: null, rider: null, struck: [], where: () => null, damage: () => null, telemetry: null },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 8, cpuMs: 4, scale: 1, bodies: 0, loose: 0, burning: 0, paused: false, resting: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 13, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 1000, groundAt: () => 50, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'South Van Ness Ave',
    endpointBase: null, storage: deferStore, heartbeatMs: 2000, deferPeriodic: true,
    crashState: () => ({ settingsOpen: false, feedbackOpen: false, debris: 0, smokeGrids: 0, smokeCells: 0, pageWasm: 16 << 20, moverWasm: 0, makerWasm: [], gpu: null }),
  })
  syncWrites = 0
  deferRec.frame(0.016, 16, performance.now() + 3000)
  deferRec.event('scale_changed', { scale: 0.6 })
  deferRec.event('crash', { speed: 50 })
  check(syncWrites === 0, `deferPeriodic keeps periodic heartbeat, scale_changed, and crash off synchronous rAF (syncWrites=${syncWrites})`)
  await new Promise((r) => setTimeout(r, 15))
  check(syncWrites === 1, `coalesced post-frame timer flushes exactly 1 breadcrumb write (writes=${syncWrites})`)
  const beforeCold = syncWrites
  deferRec.event('cold_draw', { n: 2 })
  check(syncWrites === beforeCold + 1, `immediate crash event cold_draw still writes synchronously (writes=${syncWrites - beforeCold})`)
  deferRec.enabled = false
}

// ── 7. A session that sits at 16 fps is reported (December 8, 2026) ─────────
// The owner played at a steady 16 fps for 26 s and the recorder raised one `frame_stall`, because it only flags
// single gaps over 150 ms. `low_frame_rate` judges the median gap of the last 10 s of active play against the target,
// and every report carries the adapter, the governor, the target and the resolution setup.
console.log('7. recorder.ts: low_frame_rate for a session held under its target; hardware and pacing facts in every report')
{
  const governor = { role: 'performance', scale: 0.62, floor: 0.5, shed: 2, pinned: true, pinnedReason: 'saved-scale' }
  const resolution = { setup: 'auto', auto: true, autoDetected: true, detected: 'high', fixed: false }
  const make = ({ targetFps, paused = false } = {}) => {
    const flags = { paused }
    const rec = createRecorder({
      build: 'test', localRealm: 'sf', bay: false,
      env: () => ({ ua: 'Mozilla/5.0 test', gpu: { vendor: 'apple', architecture: 'metal-3', device: '', description: 'Apple M2', limits: { big: 1 } } }),
      release: async () => 'test', gpuFaults: () => [],
      pose: { x: 100, y: 66, z: 100, yaw: 0, pitch: 0 }, fov: () => 60,
      view: () => ({ eye: [1000, 660, 1000], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }),
      march: { pickDrawn: async () => null },
      me: { on: false, feet: null, aloft: false, canopy: false, figure: null },
      input: { top: 'moving', held: () => false, stick: [0, 0] },
      alive: { things: [], riding: null, rider: null, struck: [], where: () => null, damage: () => null, telemetry: null },
      street: () => null,
      worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
      mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
      perf: () => ({ frameMs: 60, gpuMs: 40, cpuMs: 12, scale: 0.62, bodies: 0, loose: 0, burning: 0, paused: flags.paused, resting: false, mapOpen: false, firstStill: false, ...(targetFps !== undefined ? { targetFps } : {}) }),
      settings: () => ({ hour: 13, rain: 0, fog: 0, graphics: 'high', hud: null }),
      governor: () => governor,
      resolution: () => resolution,
      clock: () => 1000, groundAt: () => 50, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
      endpointBase: null, storage: null,
    })
    return { rec, flags }
  }
  // Synthetic frame times start at the recorder's own clock, as rAF's do (cooldowns and holds run on the wall clock).
  const play = (rec, from, gapMs, seconds) => {
    let t = from
    const end = from + seconds * 1000
    while (t < end) { t += gapMs; rec.frame(gapMs / 1000, gapMs, t) }
    return t
  }
  const lows = (rec) => rec.anomalies.filter((a) => a.kind === 'low_frame_rate')

  {
    const { rec } = make({ targetFps: 60 })
    play(rec, performance.now(), 62, 30)
    const got = lows(rec)
    const d = got[0]?.detail ?? {}
    check(got.length === 1 && got[0].severity === 'high',
      `30 s of 62 ms gaps at target 60 raises low_frame_rate once inside its cooldown (got ${got.length})`)
    check(d.fpsP50 === 16 && d.targetFps === 60 && d.windowS >= 10 && d.gpuMs === 40 && d.cpuMs === 12 && d.scale === 0.62 && d.graphics === 'high'
      && d.governor?.role === 'performance' && d.governor?.shed === 2,
    `its detail names the fps, the target, the window, the timings, the graphics and the governor (${JSON.stringify(d)})`)
    check(/16 fps/.test(got[0]?.summary ?? '') && /60/.test(got[0]?.summary ?? ''), `its summary says the fps and the target ("${got[0]?.summary}")`)
    check(rec.summary().anomaliesByKind.low_frame_rate === 1, `summary() counts it by kind (${JSON.stringify(rec.summary().anomaliesByKind)})`)
    rec.enabled = false
  }
  {
    const { rec } = make({ targetFps: 60 })
    play(rec, performance.now(), 16.7, 30)
    check(lows(rec).length === 0, `30 s at 60 fps raises none (got ${lows(rec).length})`)
    rec.enabled = false
  }
  {
    const { rec } = make({ targetFps: 30 })
    play(rec, performance.now(), 33.3, 30)
    check(lows(rec).length === 0, `30 s locked at 30 fps with target 30 raises none (got ${lows(rec).length})`)
    rec.enabled = false
  }
  {
    const { rec } = make()
    play(rec, performance.now(), 62, 30)
    check(lows(rec)[0]?.detail?.targetFps === 60, `with no target given the detector judges against 60 (got ${lows(rec)[0]?.detail?.targetFps})`)
    rec.enabled = false
  }
  {
    const { rec } = make({ targetFps: 60, paused: true })
    play(rec, performance.now(), 62, 30)
    check(lows(rec).length === 0, `30 s of slow frames while paused raises none (got ${lows(rec).length})`)
    rec.enabled = false
  }
  {
    const { rec } = make({ targetFps: 60 })
    const hold = rec.beginHold('test', 60_000)
    const t = play(rec, performance.now(), 62, 30)
    rec.endHold(hold)
    play(rec, t, 16.7, 5)
    check(lows(rec).length === 0, `30 s of slow frames inside a harness hold raise none (got ${lows(rec).length})`)
    rec.enabled = false
  }
  {
    const { rec } = make({ targetFps: 60 })
    let t = play(rec, performance.now(), 16.7, 15)
    t += 40_000
    rec.frame(0.05, 40_000, t)
    play(rec, t, 16.7, 15)
    check(lows(rec).length === 0, `one 40 s resume gap in a 60 fps session raises none (got ${lows(rec).length})`)
    rec.enabled = false
  }
  {
    // A 16 fps session that hitches 1.5 s every 8 s is still slow: the hitches are left out, the window still fills.
    const { rec } = make({ targetFps: 60 })
    let t = performance.now()
    for (let k = 0; k < 5; k++) {
      t = play(rec, t, 62, 8)
      t += 1500
      rec.frame(1.5, 1500, t)
    }
    check(lows(rec).length === 1, `40 s of 62 ms gaps with a 1.5 s hitch every 8 s raises low_frame_rate (got ${lows(rec).length})`)
    rec.enabled = false
  }
  {
    // The median, not the mean: 60% of frames on time and 40% at 62 ms is a hitchy 60 fps (mean 34.9 ms), not a slow one.
    const mixed = (fastShare) => {
      const { rec } = make({ targetFps: 60 })
      let t = performance.now()
      const end = t + 30_000
      for (let i = 0; t < end; i++) {
        const g = (i % 5) < fastShare * 5 ? 16.7 : 62
        t += g
        rec.frame(g / 1000, g, t)
      }
      const n = lows(rec).length
      rec.enabled = false
      return n
    }
    const mostlyOnTime = mixed(0.6)
    const mostlySlow = mixed(0.4)
    check(mostlyOnTime === 0 && mostlySlow === 1,
      `the median decides: 60% on time raises none (got ${mostlyOnTime}), 60% at 62 ms raises one (got ${mostlySlow})`)
  }
  {
    const { rec } = make({ targetFps: 60 })
    play(rec, performance.now(), 62, 8)
    check(lows(rec).length === 0, `the first 10 s of a session are not judged (got ${lows(rec).length})`)
    const snap = rec.snapshotSync({ reason: 'test' })
    const m = snap.meta
    check(m.gpu?.vendor === 'apple' && m.gpu?.description === 'Apple M2' && m.gpu?.limits === undefined,
      `a report's meta carries the adapter's vendor, architecture, device and description only (${JSON.stringify(m.gpu)})`)
    check(m.governor?.role === 'performance' && m.governor?.scale === 0.62 && m.governor?.floor === 0.5 && m.governor?.shed === 2 && m.governor?.pinned === true && m.governor?.pinnedReason === 'saved-scale',
      `a report's meta carries the governor and why its scale is pinned (#1879) (${JSON.stringify(m.governor)})`)
    check(m.targetFps === 60, `a report's meta carries the target frame rate (${m.targetFps})`)
    check(m.resolution?.setup === 'auto' && m.resolution?.detected === 'high' && m.resolution?.fixed === false && Object.keys(m.resolution ?? {}).length === 5,
      `a report's meta carries the resolution setup, trimmed to five keys (${JSON.stringify(m.resolution)})`)
    // The smallest trimmed stage keeps them too.
    const big = { ...snap, events: Array.from({ length: 12 }, (_, i) => ({ t: i, kind: 'x', data: { pad: 'p'.repeat(7000) } })) }
    const fitted = JSON.parse(fitBeaconPayload(big).body)
    check(fitted.meta?.gpu?.vendor === 'apple' && fitted.meta?.governor?.role === 'performance' && fitted.meta?.targetFps === 60 && fitted.meta?.resolution?.setup === 'auto',
      `the trimmed beacon keeps gpu, governor, targetFps and resolution (${JSON.stringify(fitted.meta && { gpu: fitted.meta.gpu, targetFps: fitted.meta.targetFps })})`)
    const { payload } = await rec.report('slow', { screenshot: false, submit: false })
    check(payload.meta.gpu?.vendor === 'apple' && payload.meta.governor?.shed === 2 && payload.meta.targetFps === 60 && payload.meta.resolution?.setup === 'auto'
      && !JSON.stringify({ gpu: payload.meta.gpu, governor: payload.meta.governor, resolution: payload.meta.resolution }).includes('Mozilla'),
    `a feedback payload carries the same facts and no user agent in them (${JSON.stringify(payload.meta.gpu)})`)
    rec.enabled = false
  }
}

if (failures.length) {
  console.error(`\nfeedback-anomalies FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nfeedback-anomalies: ok')
