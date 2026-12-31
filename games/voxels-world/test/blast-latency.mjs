// Headless logic test for Fireball & blast latency instrumentation (#2268, slice 2).
// Exercises real `spells.ts` (`caster`), real `physics-bridge.ts` (`createMoverBridge`),
// real `told.ts` (`readInto`), and real `recorder.ts` (`createRecorder`) with a mocked mover
// worker answering within one 60 Hz frame.
//
//   node --test games/voxels-world/test/blast-latency.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ball } from '../../../engine/page/edits.ts'
import { createRecorder } from '../../../engine/page/recorder.ts'
import * as recorderShared from '../../../engine/page/recorder/shared.ts'
import { caster, LIBRARY } from '../../../engine/page/spells.ts'
import { createToldScratch, readInto } from '../../../engine/page/told.ts'

/** Encodes one real BORN record (tag 2) understood by `told.ts` `readInto`. */
function bornWords(id, cells = 27) {
  const buf = new ArrayBuffer((2 + 13) * 4)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  const i32 = new Int32Array(buf)
  u32[0] = 2 // BORN
  u32[1] = 13 // 11 header words + 2 face words
  u32[2] = id
  u32[3] = cells
  u32[4] = 3; u32[5] = 3; u32[6] = 3
  f32[7] = 1.5; f32[8] = 1.5; f32[9] = 1.5
  i32[10] = 0; i32[11] = 10; i32[12] = 0
  u32[13] = 0; u32[14] = 0
  return u32
}

/** Creates a headless real `Recorder` with no browser globals or storage side effects. */
function makeRecorder() {
  const perfSnap = {
    frameMs: 16.7, gpuMs: 4, cpuMs: 3, scale: 1, bodies: 0, loose: 0, burning: 0,
    resting: false, paused: false, mapOpen: false, firstStill: false,
  }
  const settingsSnap = { hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }
  const worldSnap = { wanted: 0, stale: 0, ready: 16, poolUsed: 0, poolWords: 1000, full: 0, crashed: 0 }
  const mendSnap = { movers: 0, makers: 0 }
  const stick = [0, 0]
  const pose = { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 }
  const view = { eye: [0, 100, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  return createRecorder({
    build: 'blast-latency-test', localRealm: 'sf', bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick, push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose, fov: () => 70, view: () => view,
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => worldSnap,
    mended: () => mendSnap,
    tileFails: () => 0,
    perf: () => perfSnap,
    settings: () => settingsSnap,
    clock: () => 1,
    groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Test St',
    endpointBase: null,
    storage: null,
    locks: null,
    probeTargets: { console: null, window: null, document: null },
  })
}

async function withBridge({ paged = false, onWorkerPost, onBlasted = () => {}, onBlast = () => {}, rubble = null } = {}, fn) {
  const was = {
    Worker: globalThis.Worker,
    location: globalThis.location,
    engine: globalThis.engine,
    setInterval: globalThis.setInterval,
  }
  const timers = []
  const workers = []
  const asks = []
  globalThis.setInterval = (...args) => { const t = was.setInterval(...args); timers.push(t); return t }
  globalThis.Worker = class MockWorker {
    constructor() { workers.push(this) }
    postMessage(ask) {
      asks.push(ask)
      onWorkerPost?.(ask, this)
    }
    addEventListener() {}
    terminate() {}
  }
  globalThis.location = new URL('http://localhost/')
  globalThis.engine = {}

  const rec = makeRecorder()
  try {
    const { createMoverBridge } = await import('../places/sf/main/physics-bridge.ts')
    const noop = () => {}
    let bodies = 0
    let ticking = false
    let sent = 0
    const core = {
      memory: new WebAssembly.Memory({ initial: 1 }),
      edits_room: () => 0,
      world_edit: noop,
      world_kind: () => 8, // BRICK
    }
    const pendingPagedEdits = []
    const world = {
      stats: { stale: 0, made: 1 },
      editCount: 0,
      paged: paged ? { pendingEdits: false, farSeeded: true, rooms: new Set(), resetRooms: noop } : null,
      edit(edit, hooks) {
        this.editCount++
        if (paged && hooks?.receive) pendingPagedEdits.push({ edit, hooks })
      },
      pruneTransientEdits: noop,
    }
    const bridge = await createMoverBridge({
      query: globalThis.location.searchParams,
      stageWorkbench: false,
      flying: false,
      joined: null,
      moverBudget: { tier: 0, keeps: 64, maxBodies: 128, maxFires: 1024 },
      core,
      getInner: () => core,
      nearMain: async () => true,
      world,
      merge: (edits) => edits[0],
      farModel: { edited: noop },
      march: { rain: 0, pick: async () => null },
      staff: { changed: noop },
      falling: { add: (born) => ({ born, cell: 1, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy: noop }) },
      smoke: { blast: noop, blastRegion: () => ({ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }), flame: noop, spray: noop, ball: noop, glint: noop },
      debris: { burst: noop, spark: noop },
      water: { set: noop, landings: [] },
      ragdolls: { ingestPoses: noop },
      over: { notice: noop },
      pose: { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 },
      view: () => ({ eye: [0, 100, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
      engineFrame: { eyeVelocity: [0, 0] },
      deliveryAsked: false,
      scenarioAsked: '',
      directLL: false,
      afterDissolve: Promise.resolve(),
      getDissolved: () => true,
      getAhead: () => null,
      getPodiumActive: () => false,
      isLost: () => false,
      getResetInProgress: () => false,
      getTicking: () => ticking,
      setTicking: (v) => { ticking = v },
      getTickSentAt: () => sent,
      setTickSentAt: (v) => { sent = v },
      getBodies: () => bodies,
      setBodies: (v) => { bodies = v },
      getFlames: () => new Float32Array(0),
      setFlames: noop,
      getWorldPace: () => 1,
      getFrameMs: () => 16.7,
      getScale: () => 1,
      post: async () => true,
      report: { notes: [] },
      spent: { heard: 0 },
      spoiled: [],
      markGiEditPending: noop,
      trackLampEdit: noop,
      showLamps: noop,
      shocks: [],
      folkClock: { now: () => 0 },
      folkSeen: new Map(),
      off: new Set(),
      colours: new Float32Array(256 * 4),
      stuff: new Float32Array(16 * 8),
      getAlive: () => ({ things: [], riding: null, left: null, chunks: noop, heard: noop, where: () => null, tune: { crashFeel: 1 } }),
      getMe: () => ({ edit: noop, heard: noop, id: 0, feet: null, drawn: noop, asked: noop }),
      getShadow: () => null,
      loseShadow: noop,
      getCleave: () => null,
      getRewind: () => null,
      getRubble: () => rubble,
      getPillars: () => null,
      getEars: () => null,
      getStreetLife: () => null,
      getPoliceFeat: () => null,
      getLocalRagdolls: () => false,
      getThrown: () => [],
      getKnockByVehicle: () => noop,
      getTelemetry: () => rec,
      blasted: onBlasted,
      shots: () => ({ heard: noop }),
      createToldScratch,
      extrapolatePose: () => false,
      readInto,
      rehireDelay: () => 0,
      ball,
      boxEdit: noop,
      clusterBoxes: () => [],
      rows: noop,
      splitWideRemovals: () => [],
      strikePedestrians: noop,
      onBlast,
      onRoadContact: noop,
      onCollision: noop,
    })
    return await fn({ bridge, rec, asks, workers, pendingPagedEdits })
  } finally {
    rec.dispose()
    timers.forEach(clearInterval)
    for (const w of workers) w.terminate()
    Object.assign(globalThis, was)
  }
}

const latencyEvents = (rec) =>
  rec.snapshotSync().events.filter((e) => e.kind === (recorderShared.BLAST_LATENCY_EVENT ?? 'blast_latency'))

test('recorder/shared.ts exports BLAST_LATENCY_EVENT', () => {
  assert.equal(recorderShared.BLAST_LATENCY_EVENT, 'blast_latency')
})

test('Fireball records fireballFlightMs, impactToBlastMs (<100 ms), and blastToFirstBodyMs for a one-frame mover reply', async () => {
  const replyDelayMs = 6 // well within one 16.7 ms frame
  const pendingReplies = []
  await withBridge({
    onWorkerPost(ask, worker) {
      if (!ask.blast) return
      const p = new Promise((resolve) => {
        setTimeout(() => {
          worker.onmessage?.({
            data: {
              age: ask.age,
              words: bornWords(101, 27),
              ms: 2.1,
              bodies: 1,
              tried: 8,
              released: true,
              burning: 0,
              flowing: false,
            },
          })
          resolve()
        }, replyDelayMs)
      })
      pendingReplies.push(p)
    },
  }, async ({ bridge, rec }) => {
    const fireball = LIBRARY.find((s) => s.name === 'Fireball')
    assert.ok(fireball, 'Fireball spell exists in LIBRARY')

    const magic = caster({
      kind: () => 8,
      feet: () => 0,
      make: () => {},
      strike: bridge.strike,
      light: () => {},
      ball: () => {},
      flash: () => {},
    })
    const view = { eye: [0, 100, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    // Target 50 m (500 cells) ahead -> deliberate flight span = max(0.16, far / 420) ~ 1.15 s.
    const why = magic.cast(fireball, { how: 'point', at: [0, 100, -500] }, view)
    assert.equal(why, null, 'Fireball cast succeeds')
    assert.equal(magic.flying, 1)

    // Advance flight in 60 Hz frames until impact, with a real 5 ms mid-flight pause so
    // `fireballFlightMs` proves `castAt` was stamped at `cast()` rather than at impact.
    let frames = 0
    while (magic.flying > 0 && frames < 200) {
      if (frames === 30) await new Promise((r) => setTimeout(r, 5))
      magic.step(1 / 60)
      frames++
    }
    assert.equal(magic.flying, 0, 'Fireball impacted')
    assert.ok(frames >= 60 && frames <= 80, `50 m fireball flies ~1.15 s at 420 cells/s (got ${frames} frames)`)

    await Promise.all(pendingReplies)

    const evs = latencyEvents(rec)
    assert.equal(evs.length, 1, `expected 1 blast_latency event, got ${evs.length}`)
    const data = evs[0].data
    assert.equal(typeof data.fireballFlightMs, 'number', 'fireballFlightMs must be a number')
    assert.equal(typeof data.impactToBlastMs, 'number', 'impactToBlastMs must be a number')
    assert.equal(typeof data.blastToFirstBodyMs, 'number', 'blastToFirstBodyMs must be a number')
    assert.ok(data.fireballFlightMs >= 3, `fireballFlightMs reflects cast->impact wall time (got ${data.fireballFlightMs})`)
    assert.ok(data.impactToBlastMs >= 0 && data.impactToBlastMs < 100, `impactToBlastMs < 100 ms (got ${data.impactToBlastMs})`)
    assert.ok(data.blastToFirstBodyMs >= 3 && data.blastToFirstBodyMs < 100, `blastToFirstBodyMs reflects mover reply (got ${data.blastToFirstBodyMs})`)
  })
})

test('paged mode measures worker round-trip in impactToBlastMs and deferred SupportJob in blastToFirstBodyMs', async () => {
  await withBridge({ paged: true }, async ({ bridge, rec, asks, workers, pendingPagedEdits }) => {
    const fireball = LIBRARY.find((s) => s.name === 'Fireball')
    const magic = caster({
      kind: () => 8, feet: () => 0, make: () => {}, strike: bridge.strike,
      light: () => {}, ball: () => {}, flash: () => {},
    })
    const view = { eye: [0, 100, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    assert.equal(magic.cast(fireball, { how: 'point', at: [0, 100, -100] }, view), null)
    while (magic.flying > 0) magic.step(1 / 60)

    assert.equal(pendingPagedEdits.length, 1, 'paged mode submits crater edit to brick worker')
    // Simulate paged brick worker replying within one frame (~5 ms).
    await new Promise((r) => setTimeout(r, 5))
    pendingPagedEdits.shift().hooks.receive({
      rooms: [],
      far: [],
      floors: [],
      impact: { kind: 8 },
    })

    const blastAsk = asks.find((a) => a.blast)
    assert.ok(blastAsk, 'mover received blast after paged commit')

    // 1. Immediate blast reply queues a SupportJob (no bodies born yet, bodies > 0).
    workers[0].onmessage?.({
      data: { age: blastAsk.age, words: new Uint32Array(0), ms: 1.5, bodies: 1, tried: 0, released: true, burning: 0, flowing: false },
    })
    assert.equal(latencyEvents(rec).length, 0, 'waits while SupportJob is pending')

    // 2. Unrelated car spawn reply must NOT satisfy blastToFirstBodyMs.
    workers[0].onmessage?.({
      data: { age: blastAsk.age, words: bornWords(201, 50), ms: 1, bodies: 2, tried: 0, released: false, spawned: 201, burning: 0, flowing: false },
    })
    assert.equal(latencyEvents(rec).length, 0, 'car spawn is not a loose blast body')

    // 3. Re-meshing existing body 201 must NOT satisfy blastToFirstBodyMs.
    workers[0].onmessage?.({
      data: { age: blastAsk.age, words: bornWords(201, 48), ms: 1, bodies: 2, tried: 0, released: false, step: true, burning: 0, flowing: false },
    })
    assert.equal(latencyEvents(rec).length, 0, 're-meshing an existing body is not a newly born blast body')

    // 4. Subsequent tick finishes SupportJob and emits first loose body (id 301).
    await new Promise((r) => setTimeout(r, 5))
    workers[0].onmessage?.({
      data: { age: blastAsk.age, words: bornWords(301, 27), ms: 2.3, bodies: 2, tried: 4, released: false, step: true, burning: 0, flowing: false },
    })

    const evs = latencyEvents(rec)
    assert.equal(evs.length, 1)
    const data = evs[0].data
    assert.equal(typeof data.fireballFlightMs, 'number')
    assert.ok(data.impactToBlastMs >= 3 && data.impactToBlastMs < 100, `paged impactToBlastMs reflects worker wait (${data.impactToBlastMs} ms)`)
    assert.ok(data.blastToFirstBodyMs >= 3 && data.blastToFirstBodyMs < 100, `deferred SupportJob blastToFirstBodyMs (${data.blastToFirstBodyMs} ms)`)
  })
})

test('direct strike without fireball and zero-body blast record cleanly; reset clears pending state', async () => {
  await withBridge({}, async ({ bridge, rec, asks, workers }) => {
    bridge.strike([0, 100, -100], 10, true)
    const blastAsk = asks.find((a) => a.blast)
    assert.ok(blastAsk)

    // Mover finishes with 0 bodies and no pending SupportJobs.
    workers[0].onmessage?.({
      data: { age: blastAsk.age, words: new Uint32Array(0), ms: 0.8, bodies: 0, tried: 0, released: true, burning: 0, flowing: false },
    })

    const evs = latencyEvents(rec)
    assert.equal(evs.length, 1)
    assert.equal(evs[0].data.fireballFlightMs, null)
    assert.ok(typeof evs[0].data.impactToBlastMs === 'number' && evs[0].data.impactToBlastMs < 100)
    assert.equal(evs[0].data.blastToFirstBodyMs, null)

    // Start a second strike, then reset before mover answers: no stale event is recorded.
    bridge.strike([0, 100, -100], 10, true)
    bridge.mover.postMessage({ forget: true })
    workers[0].onmessage?.({
      data: { age: bridge.moverAge, words: bornWords(401, 27), ms: 1, bodies: 1, tried: 2, released: true, burning: 0, flowing: false },
    })
    assert.equal(latencyEvents(rec).length, 1, 'reset cleared pending blast latency')
  })
})

test('a paged blast whose crater waits behind debris is shown within 100 ms, once (#2443)', async () => {
  const shown = [], flashes = [], laid = []
  await withBridge({
    paged: true,
    rubble: { floors: () => [], applyFloor: (tile) => laid.push(tile) },
    onBlasted: (at, _radius, _colour, prepared) => shown.push({ x: at[0], prepared: !!prepared, t: performance.now() }),
    onBlast: (at) => flashes.push(at[0]),
  }, async ({ bridge, rec, asks, pendingPagedEdits }) => {
    const reply = { rooms: [], far: [], impact: { kind: 8, floor: new Float32Array(4096) } }
    const from = performance.now()
    for (let i = 0; i < 8; i++) bridge.strike([i, 100, -100], 12, true)
    // The first crater comes at once: the worker's samples are used.
    pendingPagedEdits.shift().hooks.receive(reply)
    assert.deepEqual(shown.map((s) => [s.x, s.prepared]), [[0, true]])
    // The other seven are stuck. Nothing answers them.
    await new Promise((r) => setTimeout(r, 200))
    assert.deepEqual(shown.map((s) => s.x), [0, 1, 2, 3, 4, 5, 6, 7], 'a blast waited for its crater to be seen')
    assert.ok(shown.at(-1).t - from < 200)
    assert.deepEqual(flashes, [0, 1, 2, 3, 4, 5, 6, 7])
    assert.equal(asks.filter((a) => a.blast).length, 1, 'the mover breaks things only once the crater is in the world')
    // Late craters still reach the mover, and are not shown again.
    for (const { hooks } of pendingPagedEdits.splice(0)) hooks.receive(reply)
    assert.equal(asks.filter((a) => a.blast).length, 8)
    assert.equal(shown.length, 8)
    assert.equal(flashes.length, 8)
    // Their rubble was laid before the crater was there: it gets the crater's floor late.
    assert.deepEqual(laid.map(({ x, z, from }) => [x, z, from]), [1, 2, 3, 4, 5, 6, 7].map((i) => [i - 128, -228, 108]))
    // A refused crater is never shown late.
    bridge.strike([9, 100, -100], 12, true)
    pendingPagedEdits.shift().hooks.receive({ ...reply, refused: true })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(shown.length, 8)
    assert.ok(rec)
  })
})
